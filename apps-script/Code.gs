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
  const handlers = { login: login, search: search, book: book, cancel: cancel, listOutlets: listOutlets, bookings: bookings };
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
    const wanted = new RegExp('(^|\\D)' + String(number).replace(/\D/g, '') + '$');
    const groups = groups_(cookies);
    for (let i = 0; i < groups.length; i++) {
      const outlet = outletsIn_(cookies, groups[i])
        .filter(function (found) { return wanted.test(found.name); })[0];
      if (outlet) return { outlet: outlet };
    }
    return { outlet: null };
  });
}

// Alla uttag. De upptagna först, eftersom en bokning oftast syns där.
function listOutlets(jar) {
  return respond_(jar, function (cookies) {
    const all = [].concat.apply([], groups_(cookies).map(function (group) { return outletsIn_(cookies, group); }));
    const busy = function (outlet) { return outlet.busy; };
    return { outlets: all.filter(busy).concat(all.filter(function (outlet) { return !busy(outlet); })) };
  });
}

// Den inloggades bokade tider på högst 20 uttag. Bara egna bokningar har ett kryss på qtkund.
const BOOKINGS_PER_CALL = 20;

function bookings(jar, outlets) {
  return respond_(jar, function (cookies) {
    if (!Array.isArray(outlets) || !outlets.length || outlets.length > BOOKINGS_PER_CALL ||
        !outlets.every(function (o) { return o && /^\d+$/.test(o.id) && /^\d+$/.test(o.group); })) {
      throw new UserError_('Ogiltig förfrågan.');
    }
    const paths = outlets.map(function (o) { return './?p=outletheat&group=' + o.group + '&outlet=' + o.id; });
    const found = [];
    pages_(cookies, paths).forEach(function (html, i) {
      occasionRows_(html).forEach(function (row) {
        found.push({ outlet: outlets[i].id, occasionId: row.occasionId, text: row.text });
      });
    });
    return { bookings: found };
  });
}

// QT Kund tillåter en tid per uttag och användare, men kontrollerar det bara på sidan. Därför
// görs det här: finns en tid som användaren inte har godkänt att ta bort rörs ingenting.
// replace: id för de tider på uttaget som får tas bort.
function book(jar, outlet, date, time, replace) {
  return respond_(jar, function (cookies) {
    if (!/^\d+$/.test(outlet.id) || !/^\d+$/.test(outlet.group) ||
        !/^\d{4}-\d\d-\d\d$/.test(date) || !/^\d\d:\d\d$/.test(time)) {
      throw new UserError_('Ogiltig bokning.');
    }
    const path = './?p=outletheat&group=' + outlet.group + '&outlet=' + outlet.id;

    // Sidan hämtas först: det förnyar sessionen och visar vad som redan är bokat.
    const existing = occasionRows_(page_(cookies, path));
    const agreed = [].concat(replace || []).map(String);
    if (existing.some(function (row) { return agreed.indexOf(row.occasionId) === -1; })) {
      return { status: 'occupied', existing: existing, message: 'Det finns redan en tid på uttaget.' };
    }
    const before = existing.map(function (row) { return row.occasionId; });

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

    // Allt som kan stoppa bokningen är kontrollerat. Först nu tas de gamla tiderna bort.
    // removed skickas med i varje svar härifrån, så att appen vet vad som är borta.
    const removed = [];
    const answer = function (reply) { return Object.assign({ removed: removed }, reply); };
    for (let i = 0; i < existing.length; i++) {
      let gone;
      try {
        gone = api_(cookies, 'occasion-delete', { id: existing[i].occasionId });
      } catch (error) {
        gone = {};
      }
      if (!gone.success) {
        return answer({ status: 'failed', message: 'Den gamla tiden gick inte att ta bort' +
          (gone.error ? ': ' + text_(gone.error) : '.') + ' Ingen ny tid har bokats.' });
      }
      removed.push(existing[i]);
    }

    let result;
    try {
      result = api_(cookies, 'occasion-save', {
        outlet: outlet.id,
        occasion_stop_date: date,
        occasion_stop_time: time,
      });
    } catch (error) {
      return answer({ status: 'unknown', message: 'Svaret från qtkund gick inte att läsa.' });
    }
    if (result.error) return answer({ status: 'failed', message: text_(result.error) });
    if (!result.success) return answer({ status: 'unknown', message: 'Systemet bekräftade inte bokningen.' });

    // Bokningens id behövs för att kunna avboka i appen.
    let occasionId = null;
    try {
      occasionId = occasions_(page_(cookies, path))
        .filter(function (id) { return before.indexOf(id) === -1; })[0] || null;
    } catch (error) {
      // Bokningen är redan bekräftad. Utan id får den avbokas på qtkund.
    }
    return answer({
      status: 'booked',
      message: text_(result.success),
      occasionId: occasionId,
      cost: balance.cost ? text_(balance.cost) : null,
    });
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
    const cookie = cookieHeader_(jar);
    if (cookie) options.headers.Cookie = cookie;
    if (body && json) {
      options.contentType = 'application/json';
      options.payload = JSON.stringify(body);
    } else if (body) {
      options.payload = body;
    }

    const response = UrlFetchApp.fetch(url, options);
    const location = receive_(jar, response);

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

// Namn som token[3113][1809] ska med. Bara tecken som skulle förstöra rubriken stoppas.
function cookieHeader_(jar) {
  return Object.keys(jar)
    .filter(function (name) { return /^[^=;,\s]+$/.test(name) && !/[;\r\n]/.test(jar[name]); })
    .map(function (name) { return name + '=' + jar[name]; })
    .join('; ');
}

// Sparar svarets kakor och ger tillbaka vart det vill skicka oss, om det vill det.
function receive_(jar, response) {
  const headers = response.getAllHeaders();
  let location = null;
  Object.keys(headers).forEach(function (key) {
    if (key.toLowerCase() === 'set-cookie') storeCookies_(jar, [].concat(headers[key]));
    if (key.toLowerCase() === 'location') location = String(headers[key]);
  });
  return location;
}

// Flera sidor samtidigt. Den första hämtas ensam, så att en utgången session förnyas bara en gång.
function pages_(jar, paths) {
  const first = page_(jar, paths[0]);
  const rest = paths.slice(1);
  if (!rest.length) return [first];
  const responses = UrlFetchApp.fetchAll(rest.map(function (path) {
    return {
      url: BASE + path.replace(/^\.\//, ''),
      followRedirects: false,
      muteHttpExceptions: true,
      headers: { 'Accept-Language': 'sv-SE,sv', Cookie: cookieHeader_(jar) },
    };
  }));
  return [first].concat(responses.map(function (response, i) {
    receive_(jar, response);
    // Gick det inte rakt fram görs det om på vanligt sätt, som följer omdirigeringar och ger rätt fel.
    if (response.getResponseCode() !== 200) return page_(jar, rest[i]);
    const html = response.getContentText();
    if (isLogin_(html)) throw new LoggedOut_('Du behöver logga in igen.');
    return html;
  }));
}

function isLogin_(html) {
  return elements_(html, 'input', true).some(function (input) { return input.attributes.name === 'login'; });
}

function groups_(jar) {
  const groups = elements_(page_(jar, './?p=outletheat'), 'a')
    .map(function (a) {
      const match = /[?&]group=(\d+)$/.exec(a.attributes.href || '');
      return match && { id: match[1], area: text_(a.inner).replace(/\s*\(\d+\)$/, '') };
    })
    .filter(Boolean);
  if (!groups.length) throw new UserError_('Hittade inga områden på sidan.');
  return groups;
}

function outletsIn_(jar, group) {
  return elements_(page_(jar, './?p=outletheat&group=' + group.id), 'li')
    .map(function (row) {
      const id = /^outlet-(\d+)$/.exec(row.attributes.id || '');
      if (!id) return null;
      const spans = elements_(row.inner, 'span');
      const name = spans.filter(hasClass_('name'))[0];
      if (!name) return null;
      const busy = spans.filter(hasClass_('busy'))[0];
      return {
        id: id[1],
        group: group.id,
        name: text_(name.inner),
        area: group.area,
        busy: !!busy && !/display:\s*none/.test(busy.attributes.style || ''),
      };
    })
    .filter(Boolean);
}

// Varje bokad rad: id att avboka med och texten om när, till exempel "Fredag 18 December 07:00".
function occasionRows_(html) {
  const rows = [];
  elements_(html, 'li').forEach(function (li) {
    const occasionId = occasions_(li.inner)[0];
    if (!occasionId) return;
    const label = elements_(li.inner, 'a').filter(hasClass_('link'))[0];
    rows.push({ occasionId: occasionId, text: label ? text_(label.inner) : '' });
  });
  // Hellre en bokning utan tid än en som saknas.
  occasions_(html).forEach(function (occasionId) {
    if (!rows.some(function (row) { return row.occasionId === occasionId; })) {
      rows.push({ occasionId: occasionId, text: '' });
    }
  });
  return rows;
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
  if (isLogin_(html)) throw new LoggedOut_(loginMessage || 'Du behöver logga in igen.');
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
