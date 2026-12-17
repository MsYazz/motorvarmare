# Motorvärmare

Snabbbokning av motorvärmaruttag ovanpå QT Kund: sök på stolpens nummer, tryck på en tid.

App: https://msyazz.github.io/motorvarmare/

Författare: Ella Persson

## Delar

| Mapp | Innehåll |
| --- | --- |
| `docs/` | Webbappen, publicerad med GitHub Pages. |
| `apps-script/Code.gs` | Servern i Google Apps Script. Den pratar med QT Kund. |
| `apps-script/Index.html` | Den äldre sidan som Apps Script själv visar. |

Sidan anropar Apps Script med `POST`. Skriptet loggar in mot QT Kund, söker stolpar, bokar och avbokar.

QT Kund tillåter en tillfällig tid per stolpe och användare, men kontrollerar det bara på sidan.
Skriptet följer samma regel: finns en tid redan frågar appen innan den tas bort och den nya bokas.

Uppdateringsikonen vid *Mina bokade tider* går igenom alla stolpar, 20 åt gången, och tar de rader som har ett kryss. En tid
flera dagar fram syns inte på stolpens status när ingen kabel är inkopplad, så det räcker inte att titta
på de upptagna. En hämtning är drygt 200 anrop mot Googles dagskvot för hela skriptet.

## Lösenord och data

- Lösenordet skickas till skriptet vid inloggningen och sparas eller loggas inte.
- Inloggningskakorna från QT Kund, snabbval, favoriter och bokningslistan sparas bara i webbläsaren.
- Efter tio misslyckade inloggningar spärras användarnamnet en kvart.

## Uppdatera

- **Sidan:** ändra i `docs/` och pusha till `main`.
- **Servern:** klistra in `Code.gs` i Apps Script-projektet och välj *Deploy, Manage deployments*. Redigera
  distributionen *API för GitHub Pages* och välj *New version*. Adressen i `docs/index.html` är oförändrad.
