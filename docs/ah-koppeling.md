# AH-kassabonnen automatisch ophalen

De app haalt je kassabonnen uit de AH-app op, met het product per regel, en koppelt elke bon aan de
uitgave bij Albert Heijn met hetzelfde gepinde bedrag. Daarna gaat het vanzelf: bij het openen van de app, hooguit eens per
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
verkeer langs loopt. `npm run check:repo` weigert bestanden met "token" in de naam (`*token*.json`);
de inhoud van een AH-token herkent de scan niet, dus zet zo'n token nooit in een ander bestand.

Twee dingen die bij deze opzet horen en die je moet weten:

- **Alles onder `floriandekker.github.io` deelt één opslag.** Een andere GitHub Pages-site onder
  hetzelfde account kan de database van FinanceTracker lezen, met je AH-login en je financiële
  gegevens erin, en komt ook door de controle van het doorgeefluik. Zet onder dit account dus geen
  site met code van anderen. De echte oplossing is een eigen (sub)domein voor FinanceTracker.
- **Het doorgeefluik is geen slot.** De controle op herkomst houdt browsers tegen, geen programma dat
  de herkomst zelf invult. Wie het adres kent kan er met een eigen AH-login de vier leesvragen van de
  app mee stellen. Jouw gegevens krijgt hij daar niet mee: die zitten achter jouw login.

## Waarom een doorgeefluik

AH weigert verzoeken die uit een browser komen (403 zodra er een herkomst meegestuurd wordt; getest
op 21 december 2026). FinanceTracker draait in de browser, dus er moet iets tussen dat het verzoek
doorstuurt. Dat is `worker/ah-proxy.js`: het laat alleen jouw app toe, alleen `POST`, alleen de
drie paden die de app nodig heeft, en op `/graphql` alleen de vier leesvragen van de app, letterlijk
zoals de app ze stuurt. Verandert een vraag in `src/utils/ah/client.js`, dan moet de lijst in het
doorgeefluik mee en moet je het opnieuw uitrollen; een test bewaakt dat de twee gelijk lopen.

## Eenmalig instellen

### 1. Doorgeefluik uitrollen

Je hebt een gratis account bij Cloudflare nodig. Op een computer, in de map van de repo:

```
cd worker
npx wrangler login
npx wrangler deploy
```

Lukt wrangler niet (een werklaptop blokkeert soms de programma's die het nodig heeft), dan kan het
ook via de website: dash.cloudflare.com → Workers & Pages → Create application → Hello World, naam
`ft-ah`; plak daarna bij Edit code de inhoud van `worker/ah-proxy.js` en zet bij Settings →
Variables and Secrets de tekstvariabele `ALLOWED_ORIGINS` op `https://floriandekker.github.io`.
Verandert `worker/ah-proxy.js` later, dan plak je de nieuwe versie er opnieuw in.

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
- **Koppelen:** aan de uitgave bij Albert Heijn (herkend aan "Albert Heijn" of "AH" in de
  omschrijving) met exact het gepinde bedrag binnen drie dagen, als er precies één is. Zijn er meer,
  dan alleen als er precies één op de dag van de bon staat. Past de uitgave even goed bij een andere
  losse AH-bon (iemand anders kocht met dezelfde bonuskaart voor hetzelfde bedrag), dan koppelt de
  app niets en kies je zelf. Betaalde ingeleverd statiegeld een deel, dan telt alleen wat er gepind
  is. Is er niet gepind (contant, cadeaukaart), dan blijft de bon los. De bon is er meestal eerder
  dan de bankregel: na het inlezen van een bankbestand, bij elke ronde en bij het openen van de app
  probeert de app losse AH-bonnen opnieuw. Een bon die je zelf losmaakt blijft los tot je hem zelf
  weer koppelt.
- **Dubbel voorkomen:** staat er al een bon van Albert Heijn met dezelfde datum en hetzelfde totaal
  die langs een andere weg binnenkwam (bijvoorbeeld gedeeld als pdf), dan wordt de AH-bon
  overgeslagen. Bonnen uit de AH-app herkent de app aan hun nummer. Een bon die je verwijdert komt
  niet terug.
- **Als iets mislukt:** geeft AH voor een bon geen inhoud of een fout, dan telt de app die als niet
  gelukt en probeert het de volgende ronde opnieuw; de andere bonnen komen gewoon binnen. Blijft AH
  op die ene bon een fout geven, dan blijft de melding "1 niet gelukt" staan. Zijn de productnamen
  niet op te zoeken, dan wacht de bon hooguit twee rondes en komt hij daarna met de afgekorte
  kassanamen binnen; die worden later niet meer aangevuld.
- **Back-up samenvoegen:** de AH-bon en een gedeelde pdf van dezelfde aankoop gelden als één bon.

## Getest op 21 december 2026

Met de code van de app, het doorgeefluik lokaal gedraaid en de echte AH-server: 90 bonnen van een
jaar opgehaald in 18 seconden, alle 90 tellen op tot het totaal, 524 van de 525 productregels kregen
de volledige naam.

Het doorgeefluik bij Cloudflare is dezelfde dag getest: de bonnenlijst komt door (AH accepteert
verzoeken vanaf Cloudflare), een vreemde herkomst krijgt 403.

Niet getest:

- Hoe AH andere betaalwijzen dan pinnen en ingeleverd statiegeld noemt (creditcard, cadeaukaart).
  Staat er een andere naam dan `PINNEN`, dan koppelt de bon niet vanzelf.
- Inloggen met een code via de app (de proef gebruikte een bestaande login) en hoe lang een code
  geldig blijft.
- Verversen van het token tegen de echte server, en met welke foutcode AH een ingetrokken login
  weigert (de app behandelt 400 en 401 allebei als "log opnieuw in").
- Of de bank een pinbetaling altijd binnen drie dagen na de aankoop boekt. Rond feestdagen kan dat
  langer duren; dan blijft de bon los en koppel je hem zelf.
- Wat AH antwoordt op een product dat niet meer bestaat. Geeft AH daar een fout op in plaats van
  "onbekend", dan wachten bonnen met zo'n product twee rondes voor ze binnenkomen.
- De schermen op een iPhone.

## Ontkoppelen

Instellingen → Bonnetjes & AI → Albert Heijn → AH ontkoppelen. De login verdwijnt van het toestel;
de opgehaalde bonnen blijven staan. Het doorgeefluik verwijder je met `npx wrangler delete` in
`worker/`.
