const POOL = 1071;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ZONE = 'America/New_York';
const API = 'https://api.waterdata.usgs.gov/ogcapi/v1/collections/';
const PREFERENCES_KEY = 'lake-lanier.chart-preferences';
const RANGE_OPTIONS = {
  today: { days: 1, intervals: ['hourly'] },
  '7d': { days: 7, intervals: ['hourly', 'daily'] },
  '30d': { days: 30, intervals: ['daily', 'weekly'] },
  '90d': { days: 90, intervals: ['daily', 'weekly', 'monthly'] },
  '6m': { months: 6, intervals: ['weekly', 'daily', 'monthly'] },
  '1y': { months: 12, intervals: ['weekly', 'daily', 'monthly'] },
  '10y': { months: 120, intervals: ['monthly', 'weekly', 'yearly'] },
};
const get = id => document.getElementById(id);
const range = get('range');
const interval = get('interval');
const rainToggle = get('show-rain');
const compareRain = get('compare-rain');
// Area-weighted 0.2-degree cells intersecting the USGS Buford Dam drainage basin.
// Weights were calculated from the NLDI basin polygon using a 0.01-degree sample grid.
const RAIN_CELLS = [
  [34.2,-84.2,.009151], [34.2,-84,.115146], [34.2,-83.8,.020198],
  [34.4,-84,.098545], [34.4,-83.8,.124395], [34.4,-83.6,.049048],
  [34.6,-84,.105148], [34.6,-83.8,.137027], [34.6,-83.6,.150690], [34.6,-83.4,.037569],
  [34.8,-84,.012509], [34.8,-83.8,.059110], [34.8,-83.6,.075778], [34.8,-83.4,.005686],
];
const rainCache = new Map();
let rainfallNormals;
let rainRequest;
const canvas = get('chart');
const context = canvas.getContext('2d');
const picker = get('point-picker');
const tooltip = get('tooltip');
const dateParts = new Intl.DateTimeFormat('en-US', {
  timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});
const measuredTime = new Intl.DateTimeFormat('en-US', {
  timeZone: ZONE, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});
const elevationFormat = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dates = {
  time: new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hour: 'numeric' }),
  hour: new Intl.DateTimeFormat('en-US', { timeZone: ZONE, month: 'short', day: 'numeric', hour: 'numeric', timeZoneName: 'short' }),
  day: new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }),
  full: new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }),
  month: new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', year: 'numeric' }),
  year: new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric' }),
};
const cache = new Map();
let historyRequest;
let readingRequest;
let chart;
let chartLayout;
let highlighted = -1;
let preferredInterval = 'auto';

function easternDate(timestamp) {
  const parts = Object.fromEntries(dateParts.formatToParts(timestamp).map(part => [part.type, part.value]));
  return { day: Date.UTC(+parts.year, +parts.month - 1, +parts.day), hour: +parts.hour };
}

function eastMidnight(day) {
  const candidate = day + 5 * HOUR;
  return candidate - easternDate(candidate).hour * HOUR;
}

function firstDay(today, config) {
  if (config.days) return today - (config.days - 1) * DAY;
  const date = new Date(today);
  const dayNumber = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() - config.months);
  const endOfMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
  date.setUTCDate(Math.min(dayNumber, endOfMonth.getUTCDate()));
  return +date;
}

async function fetchSeries(collection, query, signal) {
  const url = new URL(`${collection}/items`, API);
  url.search = new URLSearchParams({
    f: 'json', monitoring_location_id: 'USGS-02334400', parameter_code: '00062', skipGeometry: 'true', ...query,
  });
  const observations = new Map();
  let next = url.href;
  while (next) {
    const response = await fetch(next, { signal, cache: 'no-store' });
    if (!response.ok) throw new Error(`USGS returned ${response.status}`);
    const page = await response.json();
    for (const { properties: row } of page.features) {
      const time = Date.parse(row.time);
      const value = Number(row.value);
      if (row.unit_of_measure === 'ft' && Number.isFinite(time) && Number.isFinite(value) && value > 0) {
        observations.set(time, { time, value });
      }
    }
    const link = page.links?.find(link => link.rel === 'next');
    next = link ? new URL(link.href, next).href : null;
  }
  return [...observations.values()].sort((a, b) => a.time - b.time);
}

function showReadingStatus(message, retry = false) {
  const status = get('reading-status');
  status.textContent = message;
  status.hidden = !message;
  get('retry-reading').hidden = !retry;
}

async function loadReading() {
  readingRequest?.abort();
  readingRequest = new AbortController();
  const { signal } = readingRequest;
  showReadingStatus('Checking the latest USGS reading…');
  try {
    const observations = await fetchSeries('latest-continuous', { statistic_id: '00011' }, signal);
    if (signal.aborted) return;
    const reading = observations[observations.length - 1];
    if (!reading) throw new Error('Empty reading');
    const delta = Math.round((reading.value - POOL) * 100) / 100;
    const magnitude = Math.abs(delta);
    const direction = get('direction');
    direction.textContent = delta < 0 ? '↓' : '↑';
    direction.hidden = delta === 0;
    get('difference').textContent = magnitude.toFixed(magnitude > 0 && magnitude < 0.1 ? 2 : 1);
    get('comparison').textContent = `${delta < 0 ? 'Below' : delta > 0 ? 'Above' : 'At'} 1,071 ft (summer full pool)`;
    get('elevation').textContent = `${elevationFormat.format(reading.value)} ft`;
    get('measured').textContent = measuredTime.format(reading.time);
    showReadingStatus(Date.now() - reading.time > 3 * HOUR ? 'Latest USGS reading is more than 3 hours old.' : '');
  } catch (error) {
    if (!signal.aborted) showReadingStatus('Unable to check the latest USGS reading.', true);
  }
}

function updateIntervals() {
  const choices = ['auto', ...RANGE_OPTIONS[range.value].intervals];
  interval.replaceChildren(...choices.map(choice => new Option(choice[0].toUpperCase() + choice.slice(1), choice)));
  interval.value = choices.includes(preferredInterval) ? preferredInterval : 'auto';
}

function restoreChartPreferences() {
  try {
    const saved = JSON.parse(window.localStorage.getItem(PREFERENCES_KEY));
    if (saved && Object.hasOwn(RANGE_OPTIONS, saved.range)) {
      range.value = saved.range;
      preferredInterval = saved.interval;
      rainToggle.checked = saved.rain !== false;
      compareRain.checked = saved.compareRain !== false;
    }
  } catch {
    // The chart remains usable when browser storage is unavailable.
  }
  updateIntervals();
  compareRain.disabled = !rainToggle.checked;
}

function saveChartPreferences() {
  try {
    window.localStorage.setItem(PREFERENCES_KEY, JSON.stringify({ range: range.value, interval: interval.value, rain: rainToggle.checked, compareRain: compareRain.checked }));
  } catch {
    // The current selection still works for this visit.
  }
}

function bucketStart(time, step) {
  if (step === 'hourly') return Math.floor(time / HOUR) * HOUR;
  if (step === 'daily') return time;
  const date = new Date(time);
  if (step === 'weekly') return time - (date.getUTCDay() + 6) % 7 * DAY;
  return Date.UTC(date.getUTCFullYear(), step === 'yearly' ? 0 : date.getUTCMonth(), 1);
}

function nextBucket(time, step) {
  if (step === 'hourly') return time + HOUR;
  if (step === 'daily') return time + DAY;
  if (step === 'weekly') return time + 7 * DAY;
  const date = new Date(time);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + (step === 'yearly' ? 12 : 1), 1);
}

function averageBuckets(observations, step) {
  const buckets = new Map();
  for (const { time, value } of observations) {
    const start = bucketStart(time, step);
    const bucket = buckets.get(start) ?? { time: start, sum: 0, count: 0 };
    bucket.sum += value;
    bucket.count++;
    buckets.set(start, bucket);
  }
  return [...buckets.values()].map(({ time, sum, count }) => ({ time, value: sum / count }));
}

const dateOnly = timestamp => new Date(timestamp).toISOString().slice(0, 10);

async function getRainfallNormals(signal) {
  if (rainfallNormals) return rainfallNormals;
  const response = await fetch('./rainfall-normals.json', { signal });
  if (!response.ok) throw new Error('Rainfall normals unavailable');
  const data = await response.json();
  if (Object.keys(data.daily).length !== 366 || !Object.values(data.daily).every(value => Number.isFinite(value) && value >= 0)) throw new Error('Incomplete rainfall normals');
  rainfallNormals = data.daily;
  return rainfallNormals;
}

function showRainComparison(days, normal) {
  const difference = get('rain-difference');
  const total = days.reduce((sum, day) => sum + day.value, 0);
  const expected = days.reduce((sum, day) => sum + normal[dateOnly(day.time).slice(5)], 0);
  const delta = total - expected;
  const magnitude = Math.abs(delta).toFixed(2);
  const direction = Number(magnitude) === 0 ? 'normal' : delta > 0 ? 'surplus' : 'deficit';
  difference.dataset.direction = direction;
  difference.textContent = `${direction === 'surplus' ? '+' : direction === 'deficit' ? '−' : ''}${magnitude} in`;
  get('rain-comparison-period').textContent = `${direction === 'surplus' ? 'Above normal' : direction === 'deficit' ? 'Below normal' : 'At normal'} · ${range.options[range.selectedIndex].text}`;
  get('rain-totals').textContent = `Actual ${total.toFixed(2)} in · Normal ${expected.toFixed(2)} in · ${days.length} days`;
  get('rain-comparison').hidden = false;
}

async function loadRain() {
  rainRequest?.abort();
  rainRequest = new AbortController();
  const { signal } = rainRequest;
  const status = get('rain-status');
  const today = easternDate(Date.now()).day;
  const start = firstDay(today, RANGE_OPTIONS[range.value]);
  const step = range.value === '10y' ? 'monthly' : ['90d','6m','1y'].includes(range.value) ? 'weekly' : 'daily';
  get('rain-label').textContent = `${step[0].toUpperCase()}${step.slice(1)} rainfall`;
  get('rain-comparison').hidden = true;
  if (chart) { chart.rain = null; drawChart(); }
  status.hidden = !rainToggle.checked;
  if (!rainToggle.checked) return;
  if (start === today) { status.textContent = 'Today’s rainfall total is available after the day ends.'; return; }
  status.textContent = 'Loading watershed rainfall…';
  try {
    const key = `${start}:${today}`;
    let days = rainCache.get(key);
    if (!days) {
      const url = new URL('https://archive-api.open-meteo.com/v1/archive');
      url.search = new URLSearchParams({ latitude: RAIN_CELLS.map(cell => cell[0]).join(','), longitude: RAIN_CELLS.map(cell => cell[1]).join(','), start_date: dateOnly(start), end_date: dateOnly(today - DAY), daily: 'precipitation_sum', models: 'best_match', timezone: ZONE, precipitation_unit: 'inch' });
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error(`Rainfall service returned ${response.status}`);
      const cells = await response.json();
      if (!Array.isArray(cells) || cells.length !== RAIN_CELLS.length) throw new Error('Incomplete watershed data');
      days = [];
      cells[0].daily.time.forEach((date, index) => {
        const values = cells.map(cell => cell.daily.precipitation_sum[index]);
        if (values.every(value => Number.isFinite(value) && value >= 0)) {
          const value = values.reduce((total, amount, i) => total + amount * RAIN_CELLS[i][2], 0);
          days.push({ time: Date.parse(date), value });
        }
      });
      rainCache.set(key, days);
    }
    if (signal.aborted || !chart) return;
    const totals = new Map();
    for (const day of days) {
      const time = bucketStart(day.time, step);
      const total = totals.get(time) ?? { time, value: 0, count: 0 };
      total.value += day.value;
      total.count++;
      totals.set(time, total);
    }
    chart.rain = { step, points: [...totals.values()], hourly: chart.step === 'hourly' };
    status.textContent = days.length ? `Watershed precipitation estimate · Open-Meteo · Through ${dates.full.format(days.at(-1).time)}. Edge periods may be partial.` : 'Rainfall data is unavailable for this range.';
    drawChart();
    updatePicker(Number(picker.value));
    if (compareRain.checked && days.length) {
      try {
        const normal = await getRainfallNormals(signal);
        if (signal.aborted) return;
        for (const day of days) {
          const bucket = totals.get(bucketStart(day.time, step));
          bucket.normal = (bucket.normal ?? 0) + normal[dateOnly(day.time).slice(5)];
        }
        chart.rain.comparison = true;
        showRainComparison(days, normal);
        status.textContent += ' Normal: 1991–2020, matching available dates.';
        drawChart();
        updatePicker(Number(picker.value));
      } catch (error) {
        if (!signal.aborted) status.textContent += ' Normal rainfall is temporarily unavailable.';
      }
    }
  } catch (error) {
    if (!signal.aborted) status.textContent = 'Rainfall is temporarily unavailable. Toggle rainfall to retry.';
  }
}

function showChartStatus(message, retry = false) {
  get('chart-message').hidden = !message;
  get('chart-status').textContent = message;
  get('retry-history').hidden = !retry;
}

async function loadHistory() {
  historyRequest?.abort();
  rainRequest?.abort();
  historyRequest = new AbortController();
  const { signal } = historyRequest;
  const config = RANGE_OPTIONS[range.value];
  const step = interval.value === 'auto' ? config.intervals[0] : interval.value;
  const hourly = step === 'hourly';
  const now = Date.now();
  const today = easternDate(now).day;
  const start = firstDay(today, config);
  const from = hourly ? eastMidnight(start) : start;
  const to = hourly ? now : today;
  const dateOnly = timestamp => new Date(timestamp).toISOString().slice(0, 10);
  const collection = hourly ? 'continuous' : 'daily';
  const cacheKey = `${collection}:${start}:${today}`;

  get('series-label').textContent = `${step[0].toUpperCase()}${step.slice(1)} average`;
  chart = null;
  get('rain-comparison').hidden = true;
  get('rain-status').hidden = true;
  highlighted = -1;
  picker.hidden = true;
  showChartStatus('Loading elevation history…');
  drawChart();
  try {
    let observations = cache.get(cacheKey);
    if (!observations) {
      observations = await fetchSeries(collection, {
        statistic_id: hourly ? '00011' : '00003',
        datetime: hourly ? `${new Date(from).toISOString()}/${new Date(to).toISOString()}` : `${dateOnly(from)}/${dateOnly(to)}`,
        limit: hourly ? '1000' : '5000',
      }, signal);
      if (signal.aborted) return;
      if (observations.length) cache.set(cacheKey, observations);
    }

    const points = averageBuckets(observations, step);
    if (!points.length) {
      showChartStatus('USGS has no readings for this range yet.', true);
      return;
    }
    chart = { points, step, from: bucketStart(from, step), to: Math.max(to, from + (hourly ? HOUR : DAY)) };
    picker.max = points.length - 1;
    picker.value = points.length - 1;
    picker.hidden = false;
    updatePicker(points.length - 1);
    showChartStatus('');
    drawChart();
    loadRain();
  } catch (error) {
    if (!signal.aborted) showChartStatus('Unable to load USGS elevation history.', true);
  }
}

function axisDate(time, step, span) {
  if (step === 'hourly') return (span < DAY ? dates.time : dates.day).format(time + (span < DAY ? 0 : easternDate(time).day - time));
  if (step === 'yearly' || span > 2 * 365 * DAY) return dates.year.format(time);
  if (step === 'monthly' || span > 180 * DAY) return dates.month.format(time);
  return dates.day.format(time);
}

function drawChart() {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const dpi = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpi);
  canvas.height = Math.round(height * dpi);
  context.setTransform(dpi, 0, 0, dpi, 0, 0);
  tooltip.hidden = true;
  chartLayout = null;
  if (!chart) return;

  const { points, from, to, step } = chart;
  const rain = chart.rain;
  const bounds = { left: 55, right: width - (rain ? 42 : 10), top: 16, bottom: height - 35 };
  const values = points.map(point => point.value);
  const minimum = Math.min(POOL, ...values);
  const maximum = Math.max(POOL, ...values);
  const spacing = [0.5, 1, 2, 5, 10, 20, 50].find(size => size * 5 >= maximum - minimum) ?? 100;
  const low = Math.floor((minimum - spacing * .2) / spacing) * spacing;
  const high = Math.ceil((maximum + spacing * .2) / spacing) * spacing;
  const x = time => bounds.left + (time - from) / (to - from) * (bounds.right - bounds.left);
  const y = level => bounds.bottom - (level - low) / (high - low) * (bounds.bottom - bounds.top);
  chartLayout = { x };

  if (rain?.points.length) {
    const maxRain = Math.max(...rain.points.map(point => Math.max(point.value, point.normal ?? 0)), 1);
    const rainStep = [0.25,.5,1,2,5,10,20].find(value => value * 4 >= maxRain) ?? 50;
    const rainMax = rainStep * 4;
    const rainY = value => bounds.bottom - value / rainMax * (bounds.bottom - bounds.top);
    const timestamp = day => rain.hourly ? eastMidnight(day) : day;
    for (const point of rain.points) {
      const left = Math.max(bounds.left, x(timestamp(point.time)));
      const right = Math.min(bounds.right, x(timestamp(nextBucket(point.time, rain.step))));
      if (right <= left) continue;
      const barWidth = Math.max(1, right - left - 2);
      const actual = point.value;
      const normal = point.normal;
      const blue = rain.comparison ? Math.min(actual, normal) : actual;
      context.fillStyle = '#a5c2d7';
      context.fillRect(left + 1, rainY(blue), barWidth, bounds.bottom - rainY(blue));
      if (rain.comparison) {
        context.fillStyle = actual >= normal ? '#65a581' : '#ca8580';
        context.fillRect(left + 1, rainY(Math.max(actual, normal)), barWidth, Math.abs(rainY(actual) - rainY(normal)));
        context.fillStyle = '#4c6268';
        context.fillRect(left + 1, rainY(normal) - .75, barWidth, 1.5);
      }
    }
    context.font = '11px -apple-system, BlinkMacSystemFont, Helvetica Neue, sans-serif';
    context.fillStyle = '#526f86';
    context.textAlign = 'left';
    context.textBaseline = 'middle';
    for (let value = 0; value <= rainMax; value += rainStep) context.fillText(`${value}″`, bounds.right + 5, rainY(value));
  }

  context.font = '13px -apple-system, BlinkMacSystemFont, Helvetica Neue, sans-serif';
  context.fillStyle = '#4c6268';
  context.strokeStyle = '#e1e8e3';
  context.lineWidth = 1;
  context.textAlign = 'right';
  context.textBaseline = 'middle';
  for (let level = low; level <= high; level += spacing) {
    context.beginPath();
    context.moveTo(bounds.left, y(level));
    context.lineTo(bounds.right, y(level));
    context.stroke();
    context.fillText(level.toLocaleString('en-US'), bounds.left - 8, y(level));
  }

  const tickCount = width < 440 ? 3 : width < 700 ? 4 : 6;
  let lastLabel;
  for (let tick = 0; tick < tickCount; tick++) {
    const time = from + (to - from) * tick / (tickCount - 1);
    const label = axisDate(time, step, to - from);
    if (label === lastLabel) continue;
    context.textAlign = tick === 0 ? 'left' : tick === tickCount - 1 ? 'right' : 'center';
    context.fillText(label, x(time), bounds.bottom + 20);
    lastLabel = label;
  }

  context.strokeStyle = '#677b7d';
  context.setLineDash([5, 5]);
  context.beginPath();
  context.moveTo(bounds.left, y(POOL));
  context.lineTo(bounds.right, y(POOL));
  context.stroke();
  context.setLineDash([]);

  const gradient = context.createLinearGradient(0, bounds.top, 0, bounds.bottom);
  gradient.addColorStop(0, '#17766e29');
  gradient.addColorStop(1, '#17766e03');
  const segments = [];
  for (const point of points) {
    const segment = segments[segments.length - 1];
    if (!segment || point.time > nextBucket(segment[segment.length - 1].time, step)) segments.push([point]);
    else segment.push(point);
  }

  context.lineWidth = 2;
  context.lineJoin = 'round';
  context.strokeStyle = '#17766e';
  for (const segment of segments) {
    const first = segment[0];
    const last = segment[segment.length - 1];
    context.beginPath();
    if (segment.length === 1) {
      context.fillStyle = '#17766e';
      context.arc(x(first.time), y(first.value), 2.5, 0, Math.PI * 2);
      context.fill();
      continue;
    }
    context.moveTo(x(first.time), y(first.value));
    for (const point of segment.slice(1)) context.lineTo(x(point.time), y(point.value));
    context.stroke();
    context.lineTo(x(last.time), bounds.bottom);
    context.lineTo(x(first.time), bounds.bottom);
    context.closePath();
    context.fillStyle = gradient;
    context.fill();
  }

  const point = points[highlighted];
  if (point) {
    context.strokeStyle = '#677b7d';
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo(x(point.time), bounds.top);
    context.lineTo(x(point.time), bounds.bottom);
    context.stroke();
    context.beginPath();
    context.fillStyle = '#17766e';
    context.arc(x(point.time), y(point.value), 4, 0, Math.PI * 2);
    context.fill();
    tooltip.textContent = pointLabel(point, step);
    tooltip.hidden = false;
    tooltip.style.left = `${Math.max(0, Math.min(width - tooltip.offsetWidth, x(point.time) - tooltip.offsetWidth / 2))}px`;
  }
}

function pointLabel(point, step) {
  const format = { hourly: dates.hour, daily: dates.full, weekly: dates.full, monthly: dates.month, yearly: dates.year }[step];
  const prefix = step === 'weekly' ? 'Week of ' : '';
  const rain = chart?.rain;
  const rainTime = rain && bucketStart(step === 'hourly' ? easternDate(point.time).day : point.time, rain.step);
  const total = rain?.points.find(item => item.time === rainTime);
  return `${prefix}${format.format(point.time)} · ${elevationFormat.format(point.value)} ft${total ? ` · ${total.value.toFixed(2)} in ${rain.step} rain${rain.comparison ? ` / ${total.normal.toFixed(2)} in normal` : ''}` : ''}`;
}

function updatePicker(index) {
  picker.value = index;
  picker.setAttribute('aria-valuetext', pointLabel(chart.points[index], chart.step));
}

function highlight(index) {
  if (index === highlighted) return;
  highlighted = index;
  if (index >= 0) updatePicker(index);
  drawChart();
}

function inspectPointer(event) {
  if (!chartLayout || !chart) return;
  const pixel = event.clientX - canvas.getBoundingClientRect().left;
  let closest = 0;
  let smallestDistance = Infinity;
  chart.points.forEach((point, index) => {
    const distance = Math.abs(chartLayout.x(point.time) - pixel);
    if (distance < smallestDistance) {
      closest = index;
      smallestDistance = distance;
    }
  });
  highlight(closest);
}

range.addEventListener('change', () => {
  updateIntervals();
  saveChartPreferences();
  loadHistory();
});
interval.addEventListener('change', () => {
  preferredInterval = interval.value;
  saveChartPreferences();
  loadHistory();
});
rainToggle.addEventListener('change', () => { compareRain.disabled = !rainToggle.checked; saveChartPreferences(); if (chart) loadRain(); });
compareRain.addEventListener('change', () => { saveChartPreferences(); if (chart) loadRain(); });
get('retry-reading').addEventListener('click', loadReading);
get('retry-history').addEventListener('click', loadHistory);
canvas.addEventListener('pointerdown', inspectPointer);
canvas.addEventListener('pointermove', event => {
  if (event.pointerType === 'mouse' || event.buttons) inspectPointer(event);
});
canvas.addEventListener('pointerleave', event => {
  if (event.pointerType === 'mouse' && document.activeElement !== picker) highlight(-1);
});
picker.addEventListener('input', () => highlight(Number(picker.value)));
picker.addEventListener('focus', () => highlight(Number(picker.value)));
picker.addEventListener('blur', () => highlight(-1));
new ResizeObserver(drawChart).observe(get('plot'));
window.addEventListener('pageshow', event => {
  if (event.persisted) {
    cache.clear();
    rainCache.clear();
    restoreChartPreferences();
    loadReading();
    loadHistory();
  }
});

restoreChartPreferences();
loadReading();
loadHistory();
