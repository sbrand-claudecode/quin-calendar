#!/usr/bin/env node
/**
 * Quin House Events → ICS Calendar Scraper
 *
 * Uses Playwright to log in via the member portal (handles Google/OAuth),
 * extracts the Peoplevine JWT from localStorage, fetches all events from
 * the JSON API, and writes a calendar.ics file for Google Calendar.
 */

// Use playwright-extra so we can layer on the stealth plugin. Quin House
// serves a different (broken) login UI to browsers it detects as automated;
// the stealth plugin masks ~hundreds of fingerprint signals that vanilla
// Playwright exposes.
const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth')();
chromium.use(stealth);
const fs = require('fs');
const path = require('path');
const he = require('he');
const { decodeStoredToken, persistRefreshToken, refreshAccessToken } = require('./quin-auth');

const BASE_URL = 'https://members.thequinhouse.com';
const EMAIL = process.env.QUIN_EMAIL;
const PASSWORD = process.env.QUIN_PASSWORD;
const OUT_DIR = process.env.OUT_DIR || path.join(__dirname, 'public');

const RUN_URL = process.env.GITHUB_RUN_ID
  ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
  : '';
const RESEED_STEPS = [
  'To re-seed:',
  '1. Sign in at members.thequinhouse.com in Chrome.',
  "2. In DevTools > Console run:  copy(JSON.parse(localStorage.getItem('pv.refresh'))['\\u0000'])",
  '3. Close the tab (do not sign out).',
  '4. GitHub > quin-calendar > Settings > Secrets and variables > Actions > QUIN_REFRESH_TOKEN > Update, and paste.',
  '5. Actions > Update Quin House Calendar > Run workflow, and check for "QUIN_REFRESH_TOKEN secret updated".',
].join('\n');

if (!EMAIL || !PASSWORD) {
  console.error('Missing QUIN_EMAIL or QUIN_PASSWORD environment variables');
  process.exit(1);
}

// Phone push via ntfy (same topic secret as the enrollment workflow). Token
// alerts need this: Gmail files self-sent mail under Sent, not the Inbox, so
// the 2026-12-05 "token rejected" email went unseen until Monday's enrollment
// failed. Never throws.
async function pushAlert(title, message) {
  const topic = (process.env.NTFY_TOPIC || '').trim();
  if (!topic) {
    console.log('NTFY_TOPIC not set — push skipped.');
    return;
  }
  try {
    const res = await fetch('https://ntfy.sh/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic, title, message: message.slice(0, 3900), priority: 5, tags: ['rotating_light'] }),
      signal: AbortSignal.timeout(15000),
    });
    console.log(res.ok ? 'Alert push sent.' : `Alert push failed: HTTP ${res.status}`);
  } catch (e) {
    console.log(`Alert push failed: ${e.name}`);
  }
}

const PUSH_RESEED_HINT = 'Calendar and Monday enrollment will fail until QUIN_REFRESH_TOKEN is re-seeded. ' +
  'The steps are in the email under Gmail > Sent.';

// Email the user directly (same Gmail app password as the spots-opened mail).
// Never throws: an alert failure must not mask the original problem.
async function emailAlert(subject, text) {
  const user = (process.env.GMAIL_USER || '').trim();
  const pass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  if (!user || !pass) {
    console.log('Gmail credentials not set — alert email skipped.');
    return;
  }
  try {
    const nodemailer = require('nodemailer');
    const transport = nodemailer.createTransport({
      host: 'smtp.gmail.com', port: 465, secure: true, auth: { user, pass },
    });
    await transport.sendMail({ from: `Quin Calendar Monitor <${user}>`, to: user, subject, text });
    console.log('Alert email sent.');
  } catch (e) {
    console.log(`Alert email failed: ${e.code || e.name}`);
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function stripHtml(html) {
  if (!html) return '';
  return he.decode(
    html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<\/div>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/\n{3,}/g, '\n\n')
  ).trim();
}

function toIcsDate(localDateStr) {
  // localDateStr is like "2026-02-27T17:00:00" (already in ET)
  // We'll output as floating local time (no Z) with TZID
  return localDateStr.replace(/[-:]/g, '').replace('T', 'T').split('.')[0];
}

function toIcsDateOnly(datePart) {
  // datePart is 'YYYY-MM-DD' → 'YYYYMMDD' (for all-day VALUE=DATE events)
  return datePart.replace(/-/g, '');
}

function nextDayIcs(datePart) {
  // Returns 'YYYYMMDD' for the calendar day after datePart (ICS exclusive-end for all-day events)
  const d = new Date(datePart + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

function formatTime(timeStr) {
  // timeStr like "10:00:00" → "10:00 AM"  /  "18:30:00" → "6:30 PM"
  const [h, min] = timeStr.split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 || 12;
  const minStr = min > 0 ? `:${String(min).padStart(2, '0')}` : '';
  return `${hour12}${minStr} ${ampm}`;
}

function getDurationHours(startTimeStr, endTimeStr) {
  // Both strings are 'HH:MM:SS'; returns decimal hours (end − start)
  const [sh, sm] = startTimeStr.split(':').map(Number);
  const [eh, em] = endTimeStr.split(':').map(Number);
  return (eh + em / 60) - (sh + sm / 60);
}

function escapeIcs(str) {
  if (!str) return '';
  return str
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '');
}

function foldLine(line) {
  // ICS spec: lines max 75 octets, fold with CRLF + space
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line + '\r\n';
  const chunks = [];
  let start = 0;
  while (start < bytes.length) {
    const limit = start === 0 ? 75 : 74;
    chunks.push(bytes.slice(start, start + limit).toString('utf8'));
    start += limit;
  }
  return chunks.join('\r\n ') + '\r\n';
}

function buildDescription(event, timeNote) {
  // timeNote: optional string like "10:00 AM – 6:00 PM", shown for all-day (4 h+) events
  const parts = [];

  // Category
  if (event.categories && event.categories.length > 0) {
    parts.push(`Category: ${event.categories.map(c => c.name).join(', ')}`);
  }

  // Price / ticket info
  if (event.tickets && event.tickets.length > 0) {
    const ticket = event.tickets[0];
    if (ticket.pricing && ticket.pricing.base_price > 0) {
      parts.push(`Price: $${ticket.pricing.base_price.toFixed(2)} per person`);
    } else if (ticket.pricing && ticket.pricing.base_price === 0) {
      parts.push('Price: Free');
    } else {
      parts.push('Price: RSVP (see event page)');
    }
    if (ticket.available_quantity > 0) {
      parts.push(`Availability: ${ticket.available_quantity} spot${ticket.available_quantity !== 1 ? 's' : ''} left`);
    }
  } else {
    parts.push('Price: Free / Included');
  }

  // Personal registration status takes precedence over event-level status
  const isConfirmed  = event.registered === true;
  const isOnWaitlist = event._waitlistSubmitted === true;

  if (isConfirmed) {
    parts.push('Status: You are Confirmed');
  } else if (isOnWaitlist) {
    parts.push('Status: You are on Waitlist');
  } else {
    // Fall back to event-level availability status
    const avail = event.availability;
    if (avail === 'sold_out') {
      parts.push('Status: Sold Out');
    } else if (avail === 'waitlist') {
      parts.push('Status: Waitlist Only');
    } else if (avail === 'available') {
      parts.push('Status: Available');
    } else if (avail && avail.toLowerCase().includes('unavailable')) {
      parts.push('Status: Unavailable');
    } else if (avail) {
      parts.push(`Status: ${avail}`);
    }
  }

  // Time note (inserted for all-day events that span 4+ hours)
  if (timeNote) {
    parts.push(`Time: ${timeNote}`);
  }

  // Event URL
  parts.push(`Event URL: ${BASE_URL}/events/${event.id}`);

  // Separator
  parts.push('');

  // Full description
  const desc = stripHtml(event.description);
  if (desc) parts.push(desc);

  return parts.join('\n');
}

function buildIcs(events, calendarName = "The 'Quin House Events") {
  const lines = [];

  lines.push('BEGIN:VCALENDAR');
  lines.push('VERSION:2.0');
  lines.push('PRODID:-//Quin House Calendar//EN');
  lines.push('CALSCALE:GREGORIAN');
  lines.push('METHOD:PUBLISH');
  lines.push(`X-WR-CALNAME:${calendarName}`);
  lines.push('X-WR-TIMEZONE:America/New_York');
  lines.push('X-WR-CALDESC:Upcoming programming at The \'Quin House member club');

  // VTIMEZONE required by RFC 5545 whenever TZID=America/New_York is used
  lines.push('BEGIN:VTIMEZONE');
  lines.push('TZID:America/New_York');
  lines.push('BEGIN:DAYLIGHT');
  lines.push('TZOFFSETFROM:-0500');
  lines.push('TZOFFSETTO:-0400');
  lines.push('TZNAME:EDT');
  lines.push('DTSTART:19700308T020000');
  lines.push('RRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3');
  lines.push('END:DAYLIGHT');
  lines.push('BEGIN:STANDARD');
  lines.push('TZOFFSETFROM:-0400');
  lines.push('TZOFFSETTO:-0500');
  lines.push('TZNAME:EST');
  lines.push('DTSTART:19701101T020000');
  lines.push('RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11');
  lines.push('END:STANDARD');
  lines.push('END:VTIMEZONE');

  for (const event of events) {
    const startLocal = event.start_date_local;
    const endLocal = event.end_date_local;

    if (!startLocal || !startLocal.date) continue;
    if (['180900'].includes(String(event.id))) continue; // excluded events

    // DTSTAMP should be stable (not today's date) so Google Calendar doesn't
    // treat every event as "modified" on every daily run. We derive it from
    // the event's own start date so it never changes unless the event does.
    const dtstamp = startLocal.date.replace(/[-:]/g, '').replace('T', 'T').slice(0, 15) + 'Z';
    const title = event.title || 'Quin House Event';
    const venue = event.venue ? event.venue.trim() : '';

    // Split ISO-like strings into date and time parts
    const startDatePart = startLocal.date.split('T')[0];               // 'YYYY-MM-DD'
    const startTimePart = (startLocal.date.split('T')[1] || '00:00:00').split('.')[0]; // 'HH:MM:SS'
    const endDatePart   = endLocal && endLocal.date ? endLocal.date.split('T')[0] : startDatePart;
    const endTimePart   = endLocal && endLocal.date
      ? (endLocal.date.split('T')[1] || startTimePart).split('.')[0]
      : startTimePart;

    const isMultiDay    = startDatePart !== endDatePart;

    // For single-day events: all-day if the event runs 4+ hours
    const durationHours = getDurationHours(startTimePart, endTimePart);
    const isAllDay      = isMultiDay || durationHours >= 4;

    // Time note added to the description whenever the event has no clock times shown
    const timeNote = isAllDay
      ? `${formatTime(startTimePart)} \u2013 ${formatTime(endTimePart)}`
      : null;

    const isTuesdaySeries = String(event.id) === '181346' && new Date() <= new Date('2026-07-14');
    const uid             = isTuesdaySeries
      ? `quin-event-${event.id}-weekly@thequinhouse.com`
      : `quin-event-${event.id}@thequinhouse.com`;
    const rawDescription  = buildDescription(event, timeNote);
    const description     = isTuesdaySeries
      ? rawDescription.replace(/(\nEvent URL:)/, '\nLocation: Pub$1')
      : rawDescription;

    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${uid}`);
    lines.push(`DTSTAMP:${dtstamp}`);

    if (isTuesdaySeries) {
      // BBQ Specials (181346): recurring weekly Tuesdays, 4–9 PM ET, Apr 7 – Jul 14 2026
      const startIcs = toIcsDate(`${startDatePart}T${startTimePart}`);
      const endIcs   = toIcsDate(`${startDatePart}T${endTimePart}`);
      lines.push(`DTSTART;TZID=America/New_York:${startIcs}`);
      lines.push(`DTEND;TZID=America/New_York:${endIcs}`);
      lines.push('RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=20260714T235959Z');
    } else if (isAllDay) {
      // All-day / multi-day: VALUE=DATE, no time component, no TZID.
      // For multi-day events DTEND is the day after the last day (ICS exclusive-end convention).
      lines.push(`DTSTART;VALUE=DATE:${toIcsDateOnly(startDatePart)}`);
      lines.push(`DTEND;VALUE=DATE:${nextDayIcs(endDatePart)}`);
    } else {
      // Short single-day event: keep the precise start/end times
      lines.push(`DTSTART;TZID=America/New_York:${toIcsDate(startLocal.date)}`);
      lines.push(`DTEND;TZID=America/New_York:${endLocal && endLocal.date ? toIcsDate(endLocal.date) : toIcsDate(startLocal.date)}`);
    }

    lines.push(`SUMMARY:${escapeIcs(title)}`);
    if (venue) lines.push(`LOCATION:${escapeIcs(venue)}`);
    lines.push(`DESCRIPTION:${escapeIcs(description)}`);
    lines.push(`URL:${BASE_URL}/events/${event.id}`);
    if (event.categories && event.categories.length > 0) {
      lines.push(`CATEGORIES:${event.categories.map(c => escapeIcs(c.name)).join(',')}`);
    }
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');

  return lines.map(foldLine).join('');
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function getToken(page) {
  // Navigate to site root — Quin House redirects unauthenticated users to the
  // login form automatically. Hitting /login directly seems to trigger a
  // different (broken) UI variant.
  console.log('  Navigating to site root...');
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded' });
  console.log('  Current URL:', page.url());

  console.log('  Waiting for email field...');
  // Prefer the stable ID when present, fall back to generic text input
  await page.waitForSelector('#login_username, input[type="text"]', { timeout: 15000 });
  await page.waitForTimeout(1500);

  // Step 1: Enter email and submit (belt-and-suspenders — handles both the
  // old UI where Enter submits, and the new UI that requires clicking CONTINUE)
  console.log('  Filling email...');
  await page.fill('#login_username, input[type="text"]', EMAIL);
  await page.waitForTimeout(800);
  console.log('  Submitting email (Enter + click)...');
  await page.press('#login_username, input[type="text"]', 'Enter').catch(() => {});
  await page.click('button[type="submit"]', { timeout: 2000 }).catch(() => {});

  console.log('  Waiting for password field...');
  try {
    await page.waitForSelector('input[type="password"]', { timeout: 15000 });
  } catch (err) {
    // Diagnostic dump — Quin House may have changed the login flow
    const screenshotPath = path.join(OUT_DIR, 'login-email-step-debug.png');
    fs.mkdirSync(OUT_DIR, { recursive: true });
    await page.screenshot({ path: screenshotPath, fullPage: true });
    console.error('  Password field never appeared. Current URL:', page.url());
    console.error('  Page title:', await page.title());
    console.error('  Screenshot saved to:', screenshotPath);
    const bodyText = await page.evaluate(() => document.body.innerText.substring(0, 2000));
    console.error('  Page body text:', bodyText);
    const debug = await page.evaluate(() => {
      const inputs = [...document.querySelectorAll('input')].map(i =>
        `<input type="${i.type}" name="${i.name}" id="${i.id}" placeholder="${i.placeholder}" value="${i.value ? '(filled)' : '(empty)'}">`
      );
      const buttons = [...document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')].map(b =>
        `<${b.tagName.toLowerCase()} type="${b.type || ''}" text="${(b.innerText || b.value || '').trim()}">`
      );
      const alerts = [...document.querySelectorAll('[class*="error"],[class*="alert"],[class*="message"],[role="alert"]')]
        .map(el => el.innerText.trim()).filter(Boolean);
      return { inputs, buttons, alerts };
    });
    console.error('  Inputs on page:', JSON.stringify(debug.inputs, null, 2));
    console.error('  Buttons on page:', JSON.stringify(debug.buttons, null, 2));
    console.error('  Alerts on page:', JSON.stringify(debug.alerts, null, 2));
    throw err;
  }
  console.log('  Password field appeared, current URL:', page.url());
  await page.waitForTimeout(800);

  // Step 2: Enter password and submit
  console.log('  Filling password...');
  await page.fill('input[type="password"]', PASSWORD);
  await page.waitForTimeout(800);
  console.log('  Clicking submit to send password...');
  // Click the submit button if present, fall back to Enter for safety
  try {
    await page.click('button[type="submit"]', { timeout: 3000 });
  } catch (e) {
    console.log('  No submit button found, pressing Enter instead...');
    await page.keyboard.press('Enter');
  }

  // Wait for redirect away from login
  console.log('  Waiting for post-login redirect...');
  try {
    await page.waitForURL(url => !url.toString().includes('/login'), { timeout: 45000 });
  } catch (err) {
    // Take a screenshot to see what the page looks like
    const screenshotPath = path.join(OUT_DIR, 'login-debug.png');
    fs.mkdirSync(OUT_DIR, { recursive: true });
    await page.screenshot({ path: screenshotPath, fullPage: true });
    console.error('  Login redirect timed out. Current URL:', page.url());
    console.error('  Page title:', await page.title());
    console.error('  Screenshot saved to:', screenshotPath);
    // Log visible text to help diagnose
    const bodyText = await page.evaluate(() => document.body.innerText.substring(0, 2000));
    console.error('  Page body text:', bodyText);
    // Log all input values and any error/alert elements
    const debug = await page.evaluate(() => {
      const inputs = [...document.querySelectorAll('input')].map(i => `${i.type}="${i.value}"`);
      const alerts = [...document.querySelectorAll('[class*="error"],[class*="alert"],[class*="message"],[role="alert"]')]
        .map(el => el.innerText);
      return { inputs, alerts };
    });
    console.error('  Input values:', JSON.stringify(debug.inputs));
    console.error('  Error/alert elements:', JSON.stringify(debug.alerts));
    throw err;
  }
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(2000);
  console.log('  Redirected to:', page.url());

  // Extract token from localStorage
  const raw = await page.evaluate(() => localStorage.getItem('pv.token'));
  if (!raw) throw new Error('Could not find pv.token in localStorage after login');

  const parsed = JSON.parse(raw);
  const tokenB64 = parsed['\u0000'];
  return atob(tokenB64);
}

// atob polyfill for Node
function atob(b64) {
  return Buffer.from(b64, 'base64').toString('utf8');
}

async function fetchAllEvents(token) {
  const { default: fetch } = await import('node-fetch');

  const headers = {
    'Authorization': `Bearer ${token}`,
    'Accept': 'application/json',
  };

  // Fetch all events (API max is 100 per page)
  const listUrl = `${BASE_URL}/api/events?group=events&order_by=start_date&page_size=100&page_number=1`;
  const listRes = await fetch(listUrl, { headers });
  if (!listRes.ok) {
    const body = await listRes.text();
    throw new Error(`Events list failed: ${listRes.status} - ${body}`);
  }
  const events = await listRes.json();

  console.log(`Fetched ${events.length} events from listing`);

  // Fetch detail for each event (for full description, ticket pricing, and personal waitlist status)
  const detailed = [];
  for (const event of events) {
    try {
      const detailRes = await fetch(`${BASE_URL}/api/events/${event.id}`, { headers });
      if (detailRes.ok) {
        const detail = await detailRes.json();

        // Fetch the waitlist survey endpoint to determine personal waitlist enrollment.
        // The event.waitlist object is an event-level config (same template ID across all events);
        // the survey's has_submitted field is the only reliable per-user indicator.
        if (detail.waitlist && detail.waitlist.endpoint) {
          try {
            const surveyRes = await fetch(`${BASE_URL}/${detail.waitlist.endpoint}`, { headers });
            if (surveyRes.ok) {
              const surveyData = await surveyRes.json();
              detail._waitlistSubmitted = surveyData.has_submitted === true;
            }
          } catch (e) {
            // Non-fatal: leave _waitlistSubmitted undefined
          }
        }

        detailed.push(detail);
      } else {
        console.warn(`  Could not fetch detail for event ${event.id}: ${detailRes.status}`);
        detailed.push(event);
      }
    } catch (err) {
      console.warn(`  Error fetching event ${event.id}:`, err.message);
      detailed.push(event);
    }
  }

  return detailed;
}

async function main() {
  // Fast path: use a stored long-lived refresh token (from localStorage.pv.refresh
  // of a real browser session) to mint a fresh 30-minute access token each run.
  // This avoids the headless-browser detection that broke the scripted login flow.
  const refreshRaw = process.env.QUIN_REFRESH_TOKEN;
  const refreshLen = refreshRaw ? refreshRaw.trim().length : 0;
  console.log(`QUIN_REFRESH_TOKEN env var: ${refreshLen > 0 ? `present (${refreshLen} chars)` : 'MISSING or empty'}`);
  if (refreshRaw && refreshRaw.trim()) {
    let refreshToken;
    try {
      refreshToken = decodeStoredToken(refreshRaw.trim());
    } catch (e) {
      throw new Error(
        `QUIN_REFRESH_TOKEN is not parseable. ` +
        `Expected the raw value of localStorage.getItem('pv.refresh'), ` +
        `or the plain refresh-token string. Parse error: ${e.message}`
      );
    }
    console.log('Refreshing access token via /api/token (browser login skipped)...');
    const { accessToken, newRefreshToken, expiresIn } = await refreshAccessToken(refreshToken);
    console.log(`  Access token acquired, expires in ${expiresIn}s`);
    if (newRefreshToken && newRefreshToken !== refreshToken) {
      console.log('  Peoplevine rotated the refresh token — persisting the new one...');
      try {
        await persistRefreshToken(newRefreshToken);
      } catch (e) {
        console.warn(`  WARNING: failed to persist rotated refresh token: ${e.message}`);
        console.warn('  This run will finish the calendar, but the NEXT run (and enrollment)');
        console.warn('  will fail until QUIN_REFRESH_TOKEN is re-seeded from your browser.');
        // The workflow fails the run at the end when this file exists, so the
        // calendar still deploys but the run shows red.
        fs.writeFileSync('token_alert.txt', e.message + '\n', 'utf8');
        await pushAlert('Quin token NOT saved — re-seed needed', PUSH_RESEED_HINT);
        await emailAlert(
          '[quin-calendar] Quin token NOT saved — re-seed QUIN_REFRESH_TOKEN',
          `The calendar run got a new Quin refresh token but could not save it to GitHub, even after retries:\n\n  ${e.message}\n\n` +
          'The next calendar run and the next enrollment will fail until you re-seed it.\n\n' + RESEED_STEPS
        );
      }
    }
    return writeOutputs(accessToken);
  }

  console.log('Launching browser...');
  // Stealth flags: Quin House serves a different (broken) login UI to
  // detectable headless browsers. Masking webdriver/automation markers
  // and using a current-Chrome user-agent gets us the normal UI.
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
    ],
  });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
    extraHTTPHeaders: {
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-CH-UA': '"Chromium";v="134", "Not=A?Brand";v="24", "Google Chrome";v="134"',
      'Sec-CH-UA-Mobile': '?0',
      'Sec-CH-UA-Platform': '"macOS"',
    },
  });
  // Hide automation fingerprints before any page JS runs
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
    // eslint-disable-next-line no-undef
    window.chrome = window.chrome || { runtime: {} };
  });
  const page = await context.newPage();

  let token;
  try {
    console.log('Logging in to Quin House member portal...');
    token = await getToken(page);
    console.log('Login successful, token acquired');
  } finally {
    await browser.close();
  }

  await writeOutputs(token);
}

async function writeOutputs(token) {
  console.log('Fetching events from API...');
  const events = await fetchAllEvents(token);
  console.log(`Processing ${events.length} events`);

  fs.mkdirSync(OUT_DIR, { recursive: true });

  const outPath = path.join(OUT_DIR, 'calendar.ics');
  fs.writeFileSync(outPath, buildIcs(events), 'utf8');
  console.log(`Written: ${outPath} (${events.length} events)`);

  // Personal calendar — only events the user is registered for or waitlisted on
  const personalEvents = events.filter(e =>
    e.registered === true || e._waitlistSubmitted === true
  );
  const personalPath = path.join(OUT_DIR, 'quin.ics');
  fs.writeFileSync(personalPath, buildIcs(personalEvents, 'Quin'), 'utf8');
  console.log(`Written: ${personalPath} (${personalEvents.length} personal events)`);

  // Also write a simple index.html for the GitHub Pages root
  const indexPath = path.join(OUT_DIR, 'index.html');
  if (!fs.existsSync(indexPath)) {
    fs.writeFileSync(indexPath, `<!DOCTYPE html>
<html>
<head><title>Quin House Calendar</title></head>
<body>
<h2>The 'Quin House Events Calendar</h2>
<p>Subscribe to this calendar in Google Calendar using the URL:</p>
<code id="url"></code>
<script>
  const u = window.location.href.replace('index.html','') + 'calendar.ics';
  document.getElementById('url').textContent = u;
</script>
</body>
</html>`, 'utf8');
  }
}

main().catch(async (err) => {
  console.error('Fatal error:', err);
  const msg = String((err && err.message) || err);
  const tokenProblem = /invalid_refresh_token|QUIN_REFRESH_TOKEN/.test(msg);
  if (tokenProblem) await pushAlert('Quin token rejected — re-seed needed', PUSH_RESEED_HINT);
  await emailAlert(
    tokenProblem
      ? '[quin-calendar] Quin token rejected — re-seed QUIN_REFRESH_TOKEN'
      : '[quin-calendar] Calendar scraper failed',
    `The Quin calendar scraper failed, so the calendar and spots-opened alerts are not updating:\n\n  ${msg.substring(0, 600)}\n\n` +
    (tokenProblem
      ? 'Enrollment uses the same token and will fail too.\n\n' + RESEED_STEPS
      : 'If this repeats on the next run (every 6 hours), check the Actions log.') +
    (RUN_URL ? `\n\nRun log: ${RUN_URL}` : '')
  );
  process.exit(1);
});
