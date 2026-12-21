# AH-kassabonnen automatisch ophalen

De app haalt je kassabonnen uit de AH-app op, met het product per regel, en koppelt elke bon aan de
uitgave met hetzelfde bedrag. Daarna gaat het vanzelf: bij het openen van de app, hooguit eens per
zes uur.

Dit is geen officiële koppeling. De app praat met de server achter de AH-app (`api.ah.nl`); AH kan
dat zonder aankondiging veranderen of blokkeren. Alleen aankopen met je bonuskaart staan erin.

## Waar je gegevens staan

| Wat | Waar | In de repo | In een back-up |
|---|---|---|---|
| Je AH-login (tokens) | Alleen in de database op je toestel | Nee | Nee, nooit |
| Het adres van je doorgeefluik | Database op je toestel | Nee | Ja |
| Je bonnen en producten | Database op je toestel | Nee | Ja |
| De code van de app en het doorgeefluik | GitHub | Ja | n.v.t. |

Bij elk verzoek gaan je token en het antwoord van AH door je eigen doorgeefluik bij Cloudflare. Dat
bewaart en logt niets (`[observability] enabled = false`), maar het is wel een derde partij waar het
verkeer langs loopt. `npm run check:repo` weigert tokens en tokenbestanden in de repo.

## Waarom een doorgeefluik

AH weigert verzoeken die uit een browser komen (403 zodra er een herkomst meegestuurd wordt; getest
op 21 december 2026). FinanceTracker draait in de browser, dus er moet iets tussen dat het verzoek
doorstuurt. Dat is `worker/ah-proxy.js`: het laat alleen jouw app toe, alleen `POST`, en alleen de
drie paden die de app nodig heeft.

## Eenmalig instellen

### 1. Doorgeefluik uitrollen

Je hebt een gratis account bij Cloudflare nodig. Op een computer, in de map van de repo:

```
cd worker
npx wrangler login
npx wrangler deploy
```

Wrangler toont daarna het adres, in de vorm `https://ft-ah.<jouw-account>.workers.dev`. Dat adres
hoort niet in de repo; je vult het alleen in de app in.

Controle: `curl -X POST https://ft-ah.<jouw-account>.workers.dev/graphql` hoort `403` te geven
(geen herkomst), en vanuit de app hoort het te werken.

### 2. Adres invullen

In de app: Instellingen → Bonnetjes & AI → Albert Heijn → plak het adres bij stap 1.

### 3. Inloggen

De inlogpagina van AH heeft een captcha en eindigt op een link die alleen de AH-app begrijpt, dus dit
gaat met de hand en op een computer:

1. Open de inlogpagina (de knop in de app, of
   `https://login.ah.nl/login?client_id=appie-ios&response_type=code&redirect_uri=appie://login-exit`)
   met DevTools open: F12 → tabblad Network.
2. Log in. De pagina blijft daarna hangen; dat hoort zo.
3. Zoek in Network het verzoek `ingelogd?_rsc=…` en open Response. Kopieer de regel met
   `appie://login-exit?code=…`. Rommel erachter is niet erg; de app haalt de code eruit.
4. Plak die regel in de app bij stap 2 en tik op Inloggen. De code werkt één keer en maar kort, dus
   stuur hem meteen naar je telefoon (bijvoorbeeld via een notitie) en plak hem direct.

Log voor de app apart in, los van andere programma's die dezelfde AH-login gebruiken. Niet getest is
of twee programma's met dezelfde login elkaars tokens ongeldig maken bij het verversen.

### 4. Ophalen

Kies bij "Bonnen vanaf" hoe ver terug je wilt en tik op Nu ophalen. Een ronde haalt hooguit 150
bonnen op; zijn er meer, dan meldt de app dat en haal je nog een keer op.

## Wat de app met een bon doet

- **Productnaam:** de volledige naam uit het AH-assortiment. Kent AH het product niet (meer), dan
  blijft de afgekorte naam van de bon staan.
- **Productgroep:** afgeleid van de categorie van AH. Soepen, sauzen, pasta en rijst vallen onder
  Overig, omdat de app daar geen eigen groep voor heeft. Een groep die je zelf aanpast wordt
  onthouden, net als bij andere bonnen.
- **Statiegeld:** een eigen regel per product met statiegeld, zodat de bon optelt tot het totaal.
- **Koppelen:** aan de uitgave met exact hetzelfde bedrag binnen drie dagen, als er precies één is.
  Betaalde ingeleverd statiegeld een deel, dan telt het gepinde bedrag. Is er geen of meer dan één
  kandidaat, dan blijft de bon los staan en koppel je hem zelf.
- **Dubbel voorkomen:** staat er al een bon met dezelfde datum en hetzelfde totaal (bijvoorbeeld
  eerder gedeeld als pdf), dan wordt de AH-bon overgeslagen. Een bon die je verwijdert komt niet terug.

## Getest op 21 december 2026

Met de code van de app, het doorgeefluik lokaal gedraaid en de echte AH-server: 90 bonnen van een
jaar opgehaald in 18 seconden, alle 90 tellen op tot het totaal, 524 van de 525 productregels kregen
de volledige naam.

Niet getest:

- Het doorgeefluik bij Cloudflare zelf. Het kan zijn dat AH verzoeken vanaf Cloudflare weigert; dan
  werkt deze route niet en is een andere plek voor het doorgeefluik nodig.
- Inloggen met een code via de app (de proef gebruikte een bestaande login) en hoe lang een code
  geldig blijft.
- Verversen van het token tegen de echte server.
- De schermen op een iPhone.

## Ontkoppelen

Instellingen → Bonnetjes & AI → Albert Heijn → AH ontkoppelen. De login verdwijnt van het toestel;
de opgehaalde bonnen blijven staan. Het doorgeefluik verwijder je met `npx wrangler delete` in
`worker/`.
