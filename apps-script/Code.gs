/**
 * Motorvärmare - snabbbokning mot qtkund.
 * Författare: Ella Persson
 *
 * Lösenordet används bara vid inloggningen och sparas eller loggas aldrig.
 * Mobilen får tillbaka kakorna från qtkund och skickar med dem vid varje anrop.
 */

const BASE = 'https://3113.qtkund.se/';

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Motorvärmare')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// Webbsidan på GitHub Pages anropar hit. Kroppen är JSON: { name, args }.
function doPost(e) {
  const handlers = { login: login, search: search, book: book, cancel: cancel };
  let reply = { ok: false, error: 'Ogiltigt anrop.' };
  try {
    const request = JSON.parse(e.postData.contents);
    if (Object.prototype.hasOwnProperty.call(handlers, request.name) && Array.isArray(request.args)) {
      reply = handlers[request.name].apply(null, request.args);
    }
  } catch (error) {
    // Trasig förfrågan: svaret ovan gäller.
  }
  return ContentService.createTextOutput(JSON.stringify(reply)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- Anropas från webbsidan ----------

// Skriptet är öppet för alla, så det får inte gå att gissa lösenord genom det.
const FAILED_PER_USER = 10;
const FAILED_TOTAL = 100;
const FAILED_SECONDS = 15 * 60;

function login(username, password) {
  const cache = CacheService.getScriptCache();
  const userKey = 'fel:' + String(username).trim().toLowerCase().slice(0, 100);
  const failed = function (key) { return Number(cache.get(key)) || 0; };
  if (failed(userKey) >= FAILED_PER_USER || failed('fel') >= FAILED_TOTAL) {
    return { ok: false, jar: {}, loggedOut: true, error: 'För många misslyckade inloggningar. Vänta en kvart och försök igen.' };
  }
  const reply = signIn_(username, password);
  if (reply.loggedOut) {
    [userKey, 'fel'].forEach(function (key) { cache.put(key, String(failed(key) + 1), FAILED_SECONDS); });
  }
  return reply;
}

function signIn_(username, password) {
  return respond_({}, function (jar) {
    request_(jar, './');
    request_(jar, './', {
      username: String(username),
      password: String(password),
      remember_me: 'on',
      login: 'Logga in',
    });
    page_(jar, './?p=outletheat', 'Inloggningen misslyckades. Kontrollera användarnamn och lösenord.');

    // Fungerar "Kom ihåg mig" när sessionen har gått ut? Prova utan sessionskakan.
    const retry = Object.assign({}, jar);
    delete retry.PHPSESSID;
    let remembered = false;
    try {
      page_(retry, './?p=outletheat');
      remembered = true;
      Object.keys(jar).forEach(function (name) { delete jar[name]; });
      Object.assign(jar, retry);
    } catch (error) {
      if (!(error instanceof LoggedOut_)) throw error;
    }
    return { remembered: remembered };
  });
}

function search(jar, number) {
  return respond_(jar, function (cookies) {
    const overview = page_(cookies, './?p=outletheat');
    const groups = elements_(overview, 'a')
      .map(function (a) {
        const match = /[?&]group=(\d+)$/.exec(a.attributes.href || '');
        return match && { id: match[1], area: text_(a.inner).replace(/\s*\(\d+\)$/, '') };
      })
      .filter(Boolean);
    if (!groups.length) throw new UserError_('Hittade inga områden på sidan.');

    for (let i = 0; i < groups.length; i++) {
      const page = page_(cookies, './?p=outletheat&group=' + groups[i].id);
      const rows = elements_(page, 'li');
      for (let j = 0; j < rows.length; j++) {
        const id = /^outlet-(\d+)$/.exec(rows[j].attributes.id || '');
        if (!id) continue;
        const spans = elements_(rows[j].inner, 'span');
        const name = spans.filter(hasClass_('name'))[0];
        if (!name) continue;
        const label = text_(name.inner);
        if (!new RegExp('(^|\\D)' + String(number).replace(/\D/g, '') + '$').test(label)) continue;
        const busy = spans.filter(hasClass_('busy'))[0];
        return {
          outlet: {
            id: id[1],
            group: groups[i].id,
            name: label,
            area: groups[i].area,
            busy: !!busy && !/display:\s*none/.test(busy.attributes.style || ''),
          },
        };
      }
    }
    return { outlet: null };
  });
}

function book(jar, outlet, date, time) {
  return respond_(jar, function (cookies) {
    if (!/^\d+$/.test(outlet.id) || !/^\d+$/.test(outlet.group) ||
        !/^\d{4}-\d\d-\d\d$/.test(date) || !/^\d\d:\d\d$/.test(time)) {
      throw new UserError_('Ogiltig bokning.');
    }
    const path = './?p=outletheat&group=' + outlet.group + '&outlet=' + outlet.id;

    // Sidan hämtas först: det förnyar sessionen och visar vad som redan är bokat.
    const before = occasions_(page_(cookies, path));

    const modal = api_(cookies, 'occasion-new-modal&outlet_id=' + outlet.id);
    const form = String(modal.html || '');
    const fields = elements_(form, 'input', true)
      .concat(elements_(form, 'select'), elements_(form, 'textarea'))
      .map(function (field) { return field.attributes.id; })
      .sort().join(',');
    if (fields !== 'occasion_stop_date,occasion_stop_time') {
      throw new UserError_('Det här uttaget har ett annat bokningsformulär. Boka på den vanliga sidan.');
    }

    const balance = api_(cookies, 'check-balance', { outlet_id: outlet.id, start: null, stop: date + ' ' + time });
    if (balance.error) throw new UserError_(text_(balance.error));
    if (balance.balance_low) throw new UserError_(text_(balance.message || 'Saldot räcker inte.'));

    let result;
    try {
      result = api_(cookies, 'occasion-save', {
        outlet: outlet.id,
        occasion_stop_date: date,
        occasion_stop_time: time,
      });
    } catch (error) {
      return { status: 'unknown', message: 'Svaret från qtkund gick inte att läsa.' };
    }
    if (result.error) throw new UserError_(text_(result.error));
    if (!result.success) return { status: 'unknown', message: 'Systemet bekräftade inte bokningen.' };

    // Bokningens id behövs för att kunna avboka i appen.
    let occasionId = null;
    try {
      occasionId = occasions_(page_(cookies, path))
        .filter(function (id) { return before.indexOf(id) === -1; })[0] || null;
    } catch (error) {
      // Bokningen är redan bekräftad. Utan id får den avbokas på qtkund.
    }
    return {
      status: 'booked',
      message: text_(result.success),
      occasionId: occasionId,
      cost: balance.cost ? text_(balance.cost) : null,
    };
  });
}

function cancel(jar, outlet, occasionId) {
  return respond_(jar, function (cookies) {
    if (!/^\d+$/.test(outlet.id) || !/^\d+$/.test(outlet.group) || !/^[\w-]+$/.test(occasionId)) {
      throw new UserError_('Ogiltig avbokning.');
    }
    const path = './?p=outletheat&group=' + outlet.group + '&outlet=' + outlet.id;
    if (occasions_(page_(cookies, path)).indexOf(occasionId) === -1) return { status: 'gone' };

    let result;
    try {
      result = api_(cookies, 'occasion-delete', { id: occasionId });
    } catch (error) {
      return { status: 'unknown', message: 'Svaret från qtkund gick inte att läsa.' };
    }
    if (result.error) throw new UserError_(text_(result.error));
    if (!result.success) return { status: 'unknown', message: 'Systemet bekräftade inte avbokningen.' };
    return { status: 'cancelled', message: text_(result.success) };
  });
}

// ---------- Hjälpfunktioner (understrecket gör dem oåtkomliga utifrån) ----------

class UserError_ extends Error {}
class LoggedOut_ extends UserError_ {}

function respond_(jar, work) {
  const cookies = Object.assign({}, jar);
  try {
    return Object.assign({ ok: true, jar: cookies }, work(cookies));
  } catch (error) {
    return {
      ok: false,
      jar: cookies,
      loggedOut: error instanceof LoggedOut_,
      error: error instanceof UserError_ ? error.message : 'Ingen kontakt med qtkund.',
    };
  }
}

// Ett anrop mot qtkund. Omdirigeringar följs för hand så att inga kakor tappas bort.
function request_(jar, path, form, json) {
  const ajax = path.indexOf('outlets.ajax.php') === 0;
  let url = BASE + path.replace(/^\.\//, '');
  let body = form || json;
  for (let hop = 0; hop < 5; hop++) {
    const options = {
      method: body ? 'post' : 'get',
      followRedirects: false,
      muteHttpExceptions: true,
      headers: { 'Accept-Language': 'sv-SE,sv' },
    };
    // Sidans egna skript skickar den här rubriken, ett vanligt inloggningsformulär gör det inte.
    if (ajax) options.headers['X-Requested-With'] = 'XMLHttpRequest';
    // Namn som token[3113][1809] ska med. Bara tecken som skulle förstöra rubriken stoppas.
    const cookie = Object.keys(jar)
      .filter(function (name) { return /^[^=;,\s]+$/.test(name) && !/[;\r\n]/.test(jar[name]); })
      .map(function (name) { return name + '=' + jar[name]; })
      .join('; ');
    if (cookie) options.headers.Cookie = cookie;
    if (body && json) {
      options.contentType = 'application/json';
      options.payload = JSON.stringify(body);
    } else if (body) {
      options.payload = body;
    }

    const response = UrlFetchApp.fetch(url, options);
    const headers = response.getAllHeaders();
    let location = null;
    Object.keys(headers).forEach(function (key) {
      if (key.toLowerCase() === 'set-cookie') storeCookies_(jar, [].concat(headers[key]));
      if (key.toLowerCase() === 'location') location = String(headers[key]);
    });

    const code = response.getResponseCode();
    if (code >= 300 && code < 400 && location) {
      if (/^https?:/i.test(location)) {
        if (location.indexOf(BASE) !== 0) throw new UserError_('qtkund skickade vidare till en annan adress.');
        url = location;
      } else {
        url = BASE + location.replace(/^(\.?\/)+/, '');
      }
      body = null;
      continue;
    }
    if (code !== 200) throw new UserError_('qtkund svarade med fel ' + code + '.');
    return response.getContentText();
  }
  throw new UserError_('qtkund skickade vidare för många gånger.');
}

function storeCookies_(jar, lines) {
  lines.forEach(function (line) {
    const match = /^\s*([^=;\s]+)=([^;]*)/.exec(line);
    if (!match) return;
    if (match[2] === '' || match[2] === 'deleted' || /max-age=0(\D|$)/i.test(line)) delete jar[match[1]];
    else jar[match[1]] = match[2];
  });
}

function page_(jar, path, loginMessage) {
  const html = request_(jar, path);
  const isLogin = elements_(html, 'input', true).some(function (input) { return input.attributes.name === 'login'; });
  if (isLogin) throw new LoggedOut_(loginMessage || 'Du behöver logga in igen.');
  return html;
}

function api_(jar, action, data) {
  const reply = request_(jar, 'outlets.ajax.php?action=' + action, null, data);
  try {
    return JSON.parse(reply);
  } catch (error) {
    throw new UserError_('qtkund gav ett svar som inte gick att tolka.');
  }
}

// Id för bokade tider. Sidans skript avbokar via element med klassen occasion-delete och data-id.
function occasions_(html) {
  return (html.match(/<[a-z][^>]*>/gi) || [])
    .map(function (tag) { return { attributes: attributes_(tag) }; })
    .filter(hasClass_('occasion-delete'))
    .map(function (element) { return element.attributes['data-id']; })
    .filter(Boolean);
}

function elements_(html, tag, isVoid) {
  const pattern = new RegExp(
    '(<' + tag + '\\b[^>]*>)' + (isVoid ? '' : '([\\s\\S]*?)</' + tag + '>'), 'gi');
  const found = [];
  let match;
  while ((match = pattern.exec(html)) !== null) {
    found.push({ open: match[1], attributes: attributes_(match[1]), inner: match[2] || '' });
  }
  return found;
}

function attributes_(tag) {
  const attributes = {};
  const pattern = /\s([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = pattern.exec(tag)) !== null) {
    attributes[match[1].toLowerCase()] = decode_(match[2] !== undefined ? match[2] : match[3]);
  }
  return attributes;
}

function hasClass_(name) {
  return function (element) {
    return (element.attributes.class || '').split(/\s+/).indexOf(name) !== -1;
  };
}

function text_(html) {
  return decode_(String(html).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function decode_(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', aring: 'å', auml: 'ä', ouml: 'ö', Aring: 'Å', Auml: 'Ä', Ouml: 'Ö' };
  return text.replace(/&(#x?[0-9a-f]+|\w+);/gi, function (whole, code) {
    if (code.charAt(0) !== '#') return code in named ? named[code] : whole;
    const hex = code.charAt(1).toLowerCase() === 'x';
    return String.fromCodePoint(parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10));
  });
}
