// Due-date entry adapted from herunan/herdr-over9k (MIT; see LICENSE).
import { exec } from "herdr";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const pad = (n) => String(n).padStart(2, "0");
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => dayKey(new Date());

// The computer's date and time preferences: day/month/year order and
// separator (its locale's d_fmt), 12- or 24-hour clock (GNOME's clock-format,
// macOS's 12/24-hour switch, else the locale's t_fmt). Read once at start
// (loadFormat); until then, and when nothing answers, 24-hour day/month/year.
const FORMAT_SH = `if [ "$(uname)" = Darwin ]; then
  loc=$(defaults read -g AppleLocale 2>/dev/null); loc=\${loc%%@*}
  LC_ALL="\${loc:-en_US}.UTF-8" locale -k d_fmt t_fmt 2>/dev/null
  [ "$(defaults read -g AppleICUForce24HourTime 2>/dev/null)" = 1 ] && echo 'clock="24h"'
  [ "$(defaults read -g AppleICUForce12HourTime 2>/dev/null)" = 1 ] && echo 'clock="12h"'
else
  locale -k d_fmt t_fmt 2>/dev/null
  c=$(gsettings get org.gnome.desktop.interface clock-format 2>/dev/null | tr -d "'")
  [ -n "$c" ] && echo "clock=\\"$c\\""
fi; true`;
let FMT = { order: ["d", "m", "y"], sep: "/", h12: false };
async function loadFormat() {
  const r = await exec("sh", ["-c", FORMAT_SH]).catch(() => null);
  const kv = Object.fromEntries([...(r?.stdout ?? "").matchAll(/^(\w+)="(.*)"$/gm)].map((m) => [m[1], m[2]]));
  const d = (kv.d_fmt ?? "").replace(/%D/g, "%m/%d/%y").replace(/%F/g, "%Y-%m-%d");
  const at = { d: d.search(/%[de]/), m: d.search(/%m/), y: d.search(/%[yY]/) };
  if (at.d >= 0 && at.m >= 0 && at.y >= 0) FMT.order = Object.keys(at).sort((a, b) => at[a] - at[b]);
  FMT.sep = /%[a-zA-Z]([^%\s])/.exec(d)?.[1] ?? FMT.sep;
  FMT.h12 = kv.clock ? kv.clock === "12h" : /%[Ilpr]/.test(kv.t_fmt ?? "");
}
// A date as the computer writes it: "4/11" (no year) or "04/11/2026" (`full`).
function fmtDate(d, full = false) {
  const part = { d: full ? pad(d.getDate()) : String(d.getDate()), m: full ? pad(d.getMonth() + 1) : String(d.getMonth() + 1), y: String(d.getFullYear()) };
  return FMT.order.filter((k) => full || k !== "y").map((k) => part[k]).join(FMT.sep);
}
// "HH:MM" as the computer's clock shows it: "15:30", or "3:30pm".
function fmtTime(hm) {
  if (!FMT.h12 || !hm) return hm;
  const [h, m] = hm.split(":").map(Number);
  return `${h % 12 || 12}${m ? `:${pad(m)}` : ""}${h < 12 ? "am" : "pm"}`;
}
// A typed day and month ("4/11", "4.11", "4-11", "4/11/2027") in the computer's
// order: [month, day, year or undefined].
function readDayMonth(word) {
  const m = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2}|\d{4}))?$/.exec(word);
  if (!m) return null;
  const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : undefined;
  const order = FMT.order.filter((k) => k !== "y");
  return order[0] === "d" ? [+m[2], +m[1], y] : [+m[1], +m[2], y];
}


// Ways to say when, after "@" (one word; a time may follow a day word):
//   today, tonight (20:00), tomorrow / tmr / tmrw
//   mon … sun (the coming one), nextfri (next week's), weekend (Saturday),
//   eow / "end of week" (Friday), "next week" (Monday), eom / "end of month",
//   "next month" (the 1st); "in 2 hours", "in a day", "this fri" (as below, spaced)
//   morning 9:00, noon 12:00, afternoon 14:00, evening 18:00, eod 17:00
//     (today, or tomorrow once that time has passed)
//   in30m, in2h, in3d, in2w, in1mo (from now)
//   4/11, 4/11/2027 (day and month in the computer's order), 2026-11-04, 12nov, nov12
//   14:30, 9am, 9:30pm (today, or tomorrow once passed)
// e.g. "@fri 9am", "@nextweek morning", "@12nov 15:00".
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const PARTS = { morning: "09:00", noon: "12:00", midday: "12:00", afternoon: "14:00", evening: "18:00", tonight: "20:00", eod: "17:00", midnight: "00:00" };
// A time: "14:30", "9am", "9:30pm", "3p", "3.30pm", "9 a.m.", "15h", "15h30",
// "1530", "5 o'clock", "15" (13–23 can only be an hour), or a part of the day.
// `loose`: any bare hour counts (it follows a day or "at"): 1–7 read as the
// afternoon ("fri 3" → 15:00), and every hour before noon does after an
// evening word (`pm`: "tonight 9" → 21:00).
function readTime(s, loose = false, pm = false) {
  let w = (s ?? "").toLowerCase().replace(/\s+/g, "").replace(/([ap])\.m\.?$/, "$1m");
  if (PARTS[w]) return PARTS[w];
  const oclock = /o'?clock$/.test(w);
  w = w.replace(/o'?clock$/, "");
  const m = /^(\d{1,2})(?:[:.](\d{2})|h(\d{2})?|(\d{2}))?([ap]m?)?$/.exec(w);
  if (!m) return null;
  let h = +m[1]; const min = +(m[2] ?? m[3] ?? m[4] ?? 0);
  const bare = !m[2] && !m[4] && !w.includes("h") && !m[5];
  if (bare && !oclock && !loose && !(h >= 13 && h <= 23)) return null;
  if (m[5]) { if (h > 12 || h === 0) return null; if (h === 12) h = 0; if (m[5][0] === "p") h += 12; }
  else if (bare && h >= 1 && h < 12 && (pm || h <= 7)) h += 12;
  return h < 24 && min < 60 ? `${pad(h)}:${pad(min)}` : null;
}
const startOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const plusDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const dayOf = (s) => DAYS.findIndex((x) => s.startsWith(x));
const monthOf = (s) => (s.length >= 3 ? MONTHS.findIndex((x) => s.startsWith(x)) : -1);
// A date this year, or next year's once it has passed.
function ahead(mo, da, today) {
  const d = new Date(today.getFullYear(), mo, da);
  if (d.getMonth() !== mo) return null;
  if (d < today) d.setFullYear(d.getFullYear() + 1);
  return d;
}
// One "@" word as { d: the day, at: "HH:MM" or null }, or null when it isn't one.
function readWhen(word, now = new Date()) {
  const w = word.toLowerCase(), today = startOf(now), dow = today.getDay();
  const hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  let m;
  if (w === "today") return { d: today, at: null };
  if (w === "tonight") return { d: today, at: PARTS.tonight };
  if (["tomorrow", "tmr", "tmrw", "tom"].includes(w)) return { d: plusDays(today, 1), at: null };
  if (PARTS[w]) return { d: PARTS[w] <= hm ? plusDays(today, 1) : today, at: PARTS[w] };
  if (w === "weekend") return { d: plusDays(today, dow === 0 ? 0 : 6 - dow), at: null };
  if (w === "eow") return { d: plusDays(today, (5 - dow + 7) % 7), at: null };
  if (w === "nextweek") return { d: plusDays(today, (1 - dow + 7) % 7 || 7), at: null };
  if (w === "eom") return { d: new Date(today.getFullYear(), today.getMonth() + 1, 0), at: null };
  if (w === "nextmonth") return { d: new Date(today.getFullYear(), today.getMonth() + 1, 1), at: null };
  if ((m = /^next([a-z]{3,})$/.exec(w)) && dayOf(m[1]) >= 0) {
    const monday = plusDays(today, (1 - dow + 7) % 7 || 7);
    return { d: plusDays(monday, (dayOf(m[1]) + 6) % 7), at: null };
  }
  if (/^[a-z]{3,}$/.test(w) && dayOf(w) >= 0) return { d: plusDays(today, (dayOf(w) - dow + 7) % 7 || 7), at: null };
  if ((m = /^in(\d+)(m|min|mins|h|hr|hrs|d|w|wk|mo)$/.exec(w))) {
    const n = +m[1], u = m[2];
    if (/^(m|min|mins|h|hr|hrs)$/.test(u)) {
      const t = new Date(now.getTime() + n * (u.startsWith("h") ? 3600000 : 60000));
      return { d: startOf(t), at: `${pad(t.getHours())}:${pad(t.getMinutes())}` };
    }
    if (u === "mo") { const d = new Date(today); d.setMonth(d.getMonth() + n); return { d, at: null }; }
    return { d: plusDays(today, n * (u === "d" ? 1 : 7)), at: null };
  }
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(w))) return { d: new Date(+m[1], +m[2] - 1, +m[3]), at: null };
  const dm = readDayMonth(w);
  if (dm) { const [mo, da, y] = dm; const d = y ? new Date(y, mo - 1, da) : ahead(mo - 1, da, today); return d ? { d, at: null } : null; }
  if ((m = /^(\d{1,2})([a-z]{3,})$/.exec(w) ?? /^([a-z]{3,})(\d{1,2})$/.exec(w))) {
    const [da, mon] = /^\d/.test(m[1]) ? [+m[1], m[2]] : [+m[2], m[1]];
    const d = monthOf(mon) >= 0 ? ahead(monthOf(mon), da, today) : null;
    return d ? { d, at: null } : null;
  }
  const at = readTime(w);
  if (at) return { d: at <= hm ? plusDays(today, 1) : today, at };
  return null;
}
// A phrase as the one word readWhen knows: "next week" → nextweek, "in 2 hours"
// → in2h, "in a day" → in1d, "end of week" → eow, "this fri" → fri, "12 nov" → 12nov.
function normWhen(s) {
  const w = s.toLowerCase().replace(/\s+/g, "");
  const m = /^in(\d+|an?|one)(minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mo)$/.exec(w);
  if (m) {
    const u = m[2].startsWith("mo") ? "mo" : m[2] === "m" || m[2].startsWith("mi") ? "m" : m[2][0];
    return `in${/^\d+$/.test(m[1]) ? m[1] : "1"}${u}`;
  }
  return { endofweek: "eow", endofmonth: "eom", endofday: "eod", thisweekend: "weekend", thisweek: "eow", thismonth: "eom" }[w] ?? w.replace(/^this(?=[a-z]{3,}$)/, "");
}
// "@tomorrow 15:00", "@fri 9am", "@next week morning", "@in 2 hours" in what's
// typed: the due ("YYYY-MM-DD" or "YYYY-MM-DD HH:MM") and the text without it.
// The longest run of up to four words after "@" that reads as a when wins, then
// a time may follow ("at" before it is fine).
function takeDue(text) {
  const head = /(?:^|\s)@(?=\S)/.exec(text);
  if (!head) return { text, due: null };
  const from = head.index + head[0].length;
  const words = [...text.slice(from).matchAll(/\S+/g)].slice(0, 9).map((x) => ({ w: x[0], end: from + x.index + x[0].length }));
  const lw = (i) => words[i]?.w.toLowerCase() ?? "";
  // A time from word i ("at" before it, a spaced "pm" after it): [time, its last word] or null.
  const timeAt = (i, loose = false, pm = false) => {
    if (lw(i) === "at") { i++; loose = true; }
    if (/^[ap]\.?m\.?$/.test(lw(i + 1))) { const t = readTime(`${lw(i)}${lw(i + 1)}`); if (t) return [t, i + 1]; }
    const t = readTime(lw(i), loose, pm);
    return t ? [t, i] : null;
  };
  // A day from word i (up to four words, "on" before it): [when, its last word] or null.
  const dayAt = (i) => {
    if (lw(i) === "on") i++;
    for (let k = Math.min(4, words.length - i); k >= 1; k--) {
      const when = readWhen(normWhen(words.slice(i, i + k).map((x) => x.w).join(" ")));
      if (when) return [when, i + k - 1];
    }
    return null;
  };
  let when, end;
  const t0 = lw(0) === "tonight" ? null : timeAt(0);
  if (t0) {
    // A time first: a day may follow ("3pm tomorrow"), else today or tomorrow.
    const d = dayAt(t0[1] + 1);
    if (d && !d[0].at) [when, end] = [{ d: d[0].d, at: t0[0] }, d[1]];
    else [when, end] = [readWhen(t0[0]), t0[1]];
  } else {
    const d = dayAt(0);
    if (!d) return { text, due: null };
    [when, end] = [{ ...d[0] }, d[1]];
    const t = timeAt(end + 1, true, (when.at ?? "") >= "12:00");
    if (t) [when.at, end] = [t[0], t[1]];
  }
  const rest = (text.slice(0, head.index) + " " + text.slice(words[end].end)).replace(/\s+/g, " ").trim();
  return { text: rest, due: when.at ? `${dayKey(when.d)} ${when.at}` : dayKey(when.d) };
}
// The phrases offered while typing after "@" (each also works as typed).
const PHRASES = ["today", "tonight", "tomorrow", "morning", "noon", "afternoon", "evening", "end of day", "this weekend", "end of week", "next week",
  "next mon", "next tue", "next wed", "next thu", "next fri", "next sat", "next sun", "end of month", "next month",
  "in 30 minutes", "in 1 hour", "in 2 hours", "in 3 hours", "in 1 day", "in 2 days", "in 3 days", "in 1 week", "in 2 weeks", "in 1 month"];

// A due as words: "today 15:00", "tomorrow", "fri 9:00", "4/11" (in the computer's formats).
function dueWords(due) {
  const [day, at] = due.split(" ");
  const d = new Date(`${day}T00:00:00`), now = new Date();
  const diff = Math.round((d - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
  const words = diff === 0 ? "today" : diff === 1 ? "tomorrow" : diff === -1 ? "yesterday" : diff > 1 && diff < 7 ? DAYS[d.getDay()] : fmtDate(d);
  return at ? `${words} ${fmtTime(at)}` : words;
}
// When it was ticked: "15:30" (today), "yesterday 9:00", "mon 9:00", "28/10".
function doneWords(on) {
  const [day, at] = on.split(" ");
  const d = new Date(`${day}T00:00:00`), now = new Date();
  const diff = Math.round((d - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
  // Today: just the time.
  if (diff === 0) return at ? fmtTime(at) : "today";
  const words = diff === -1 ? "yesterday" : diff < 0 && diff > -7 ? DAYS[d.getDay()] : fmtDate(d);
  return at ? `${words} ${fmtTime(at)}` : words;
}
const overdue = (due) => (due.includes(" ") ? new Date(due.replace(" ", "T")) : new Date(`${due}T23:59:59`)) < new Date();

// What to offer for the word being typed (the last one): "#…" projects,
// "@…" days, dates and times, and a time after "@<day> ". Each: what goes in
// (replacing that word), a label and a hint.
const TIMES = () => { const out = []; for (let h = 7; h <= 22; h++) for (const m of [0, 30]) out.push(FMT.h12 ? fmtTime(`${pad(h)}:${pad(m)}`) : `${h}:${pad(m)}`); return out; };
function suggest(value, projects) {
  const last = /(\S*)$/.exec(value)[1];
  const lower = last.toLowerCase();
  const now = new Date();
  const dayHint = (d) => `${DAYS[d.getDay()][0].toUpperCase()}${DAYS[d.getDay()].slice(1)} ${fmtDate(d)}`;
  const timeList = (want) => {
    const ampm = /^(\d{1,2})(a|p)/i.exec(want);
    if (ampm) return [`${ampm[1]}${ampm[2].toLowerCase()}m`, `${ampm[1]}:30${ampm[2].toLowerCase()}m`];
    return TIMES().filter((x) => !want || x.startsWith(want) || pad(+x.split(":")[0]) === want.padStart(2, "0").slice(0, 2) && x.startsWith(String(+want)));
  };
  if (lower.startsWith("#")) {
    const want = lower.slice(1);
    return projects.filter((p) => !want || p.key.toLowerCase().startsWith(want) || p.name.toLowerCase().startsWith(want)).slice(0, 7)
      .map((p) => ({ insert: `#${p.key}`, label: p.name, hint: p.key !== p.name ? p.key : "", color: p.color }));
  }
  // When a word lands, as its hint: "today 9:00", "Fri 7/11 9:00".
  const hintOf = (word) => {
    const r = readWhen(word, now);
    if (!r) return null;
    const diff = Math.round((r.d - startOf(now)) / 86400000);
    return `${diff === 0 ? "today" : diff === 1 ? "tomorrow" : dayHint(r.d)}${r.at ? ` ${fmtTime(r.at)}` : ""}`;
  };
  // Further words of an "@" phrase: "@next w" → week, "@in 2 h" → hours.
  const ph = /(?:^|\s)@([a-z]+(?:\s+[a-z0-9]*){1,3})$/i.exec(value);
  if (ph && !lower.startsWith("@")) {
    const typed = ph[1].toLowerCase().replace(/\s+/g, " "), n = /^in (\d+) ?[a-z]*$/.exec(typed)?.[1];
    const list = n ? ["minutes", "hours", "days", "weeks", "months"].map((u) => `in ${n} ${+n === 1 ? u.slice(0, -1) : u}`) : PHRASES;
    const got = list.filter((p) => p.startsWith(typed) && p !== typed).map((p) => ({ p, hint: hintOf(normWhen(p)) })).filter((x) => x.hint).slice(0, 7)
      .map(({ p, hint }) => ({ insert: p.slice(typed.length - last.length), label: p, hint }));
    if (got.length) return got;
  }
  if (lower.startsWith("@")) {
    const want = lower.slice(1), out = [];
    const offer = (words) => words.filter((w) => w.startsWith(want)).map((w) => ({ w, hint: hintOf(w) })).filter((x) => x.hint).slice(0, 7)
      .map(({ w, hint }) => ({ insert: `@${w}`, label: w, hint }));
    if (/^\d/.test(want)) {
      // A date (4/11, 4/11/2027) or a time (14:30, 9am) or a day and month (12nov).
      if (/[/.-]/.test(want) && !/^\d{1,2}:/.test(want)) {
        for (let k = 0; k < 400 && out.length < 7; k++) { const d = plusDays(now, k); const md = fmtDate(d); if (md.startsWith(want.replace(/[/.-]/g, FMT.sep)) && !out.some((x) => x.label === md)) out.push({ insert: `@${md}`, label: md, hint: dayHint(d) }); }
        return out;
      }
      const dm = /^(\d{1,2})([a-z]*)$/.exec(want);
      if (dm && dm[2]) return offer(MONTHS.map((x) => `${dm[1]}${x}`));
      const mins = (x) => { const t = readTime(x); return t ? +t.slice(0, 2) * 60 + +t.slice(3) : 0; };
      const nowMin = now.getHours() * 60 + now.getMinutes();
      return timeList(want).slice(0, 7).map((x) => ({ insert: `@${x}`, label: x, hint: mins(x) <= nowMin ? "tomorrow" : "today" }));
    }
    // "in…": from now.
    if (/^in\d*[a-z]*$/.test(want) && want.startsWith("i")) {
      const n = /^in(\d+)/.exec(want)?.[1];
      if (!n) return PHRASES.filter((p) => p.startsWith("in ")).map((p) => ({ p, hint: hintOf(normWhen(p)) })).slice(0, 7).map(({ p, hint }) => ({ insert: `@${p}`, label: p, hint }));
      return offer(["m", "h", "d", "w", "mo"].map((u) => `in${n}${u}`));
    }
    // A month and day: "nov", "nov1…".
    const md = /^([a-z]{3,})(\d{0,2})$/.exec(want);
    if (md && monthOf(md[1]) >= 0 && !(dayOf(md[1]) >= 0) && (md[2] || md[1].length >= 3)) {
      const mon = MONTHS[monthOf(md[1])], days = [];
      for (let k = 1; k <= 31; k++) if (String(k).startsWith(md[2])) days.push(`${mon}${k}`);
      const got = offer(days.filter((x) => x.startsWith(want) || md[2] === ""));
      if (got.length) return got;
    }
    const coming = []; for (let k = 2; k < 8; k++) coming.push(DAYS[plusDays(now, k).getDay()]);
    const list = [...PHRASES.slice(0, 3), ...coming, ...PHRASES.slice(3)];
    return list.filter((w) => w.startsWith(want)).map((w) => ({ w, hint: hintOf(normWhen(w)) })).filter((x) => x.hint).slice(0, 7)
      .map(({ w, hint }) => ({ insert: `@${w}`, label: w, hint }));
  }
  // A time after a day: "@fri 9…".
  if (/(?:^|\s)@\S+\s+\S*$/.test(value) && /^\d/.test(lower) && !/(?:^|\s)@\d/.test(value.slice(0, value.length - last.length).trim().split(/\s+/).slice(-1)[0] ?? "")) {
    return timeList(lower).slice(0, 7).map((x) => ({ insert: x, label: x, hint: "" }));
  }
  return [];
}


export { loadFormat, takeDue, dueWords, doneWords, overdue, suggest };
