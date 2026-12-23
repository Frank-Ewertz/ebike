# eBike Werkstatt-Diagnose (BES3)

Inoffizielles, **Read-Only-Diagnose-Tool** für eBike-Antriebssysteme der
Smart-System-Generation (BES3) über **WebUSB** – direkt im Browser, ohne
Build-Step, ohne Installation.

> **Hinweis:** Unabhängiges, nicht-kommerzielles Interoperabilitätsprojekt.
> Steht in **keinerlei Verbindung zur Robert Bosch GmbH** und wurde von ihr
> weder autorisiert noch unterstützt. „Bosch“, „BES3“ und „Smart System“ sind
> Marken der Robert Bosch GmbH; die Nennung erfolgt ausschließlich zu
> Beschreibungs- und Interoperabilitätszwecken. Alle Auslesungen sind
> rein lesend – es werden keine Werte auf das E-Bike geschrieben.

## Browser-Voraussetzungen

- **Desktop:** Google Chrome oder Microsoft Edge (WebUSB-fähig), HTTPS oder
  `http://localhost`
- **Android:** Chrome/Edge über HTTPS (WebUSB erfordert einen sicheren Kontext)
- USB-C-**Datenkabel** an der Buchse unter der Gummikappe der Bedieneinheit
  (Ladekabel funktionieren nicht), E-Bike eingeschaltet

## Schnellstart

```bash
# In diesem Verzeichnis:
python -m http.server 8000
# dann http://localhost:8000 in Chrome/Edge öffnen
```

1. „USB-C verbinden“ → Steuergerät in der Browser-Auswahl wählen
2. „Diagnose auslesen (BES3)“ → Akku, Antrieb, Modi, Fehlerspeicher, Service
3. „Bericht drucken“ (Druckdialog/PDF) oder „PDF-Bericht“ (2-seitiges A4-PDF)
4. Optional: „Demo-Daten simulieren“ für einen Pipeline-Test ohne E-Bike

## Funktionen

- **Echtes BES3-Protokoll** (MCSP-0x30-Frames, MessageBus-Adressen, Protobuf):
  USB-Bridge-Init, Handshake, Sequenz-Matching, Retries, Keepalive
- **Live-Diagnose**: Akku (SoC/SoH/Zyklen/Spannung/Temperatur/Kapazitäten),
  Antrieb (Odometer/Betriebszeiten/Radumfang/SW/HW/Seriennummern),
  Modus-Statistiken je ConfigId, Fehlerspeicher-RPC (Hex-Codes wie `530007`
  inkl. Schweregrad-Einstufung), Service-Intervall
- **Dashboard & Berichte**: Smartphone-first Dashboard, 2-seitiger
  A4-PDF-Export (offline generiert, keine externen Bibliotheken),
  Druckansicht, Akku-Verlauf (localStorage), JSON-Backup
- **Werkzeuge**: Hex-Sniffer, Hex-Dump-/RE-Assistent (Offset-Kalibrierung),
  konfigurierbarer Roh-Parser, Demo-Modus über die echte Protokoll-Pipeline

## Tests

```bash
node selftest.cjs   # 60 Unit-/Integrations-Tests (Protokoll, Decoder, Bericht)
node domsmoke.cjs   # DOM-Stub-Smoke-Test (Rendering-Pfad)
```

## Projektstruktur

| Datei | Zweck |
| --- | --- |
| `index.html` | UI (Dashboard, Diagnose, Verlauf, WebUSB & Sniffer) |
| `style.css` | Smartphone-first Stylesheet inkl. `@media print` |
| `bes3.js` | Echte BES3-Protokolllogik (Transport, Engine, Decoder) |
| `app.js` | Berichtsmodell, Dashboard, PDF-Export, WebUSB-Verdrahtung |
| `selftest.cjs` / `domsmoke.cjs` | Tests (Node, DOM-frei bzw. DOM-Stub) |

## Quellen & Lizenzen

Protokoll- und Adresswissen basiert auf veröffentlichten Forschungsprojekten:

- [`pogo787/bes3-workshop`](https://github.com/pogo787/bes3-workshop) –
  Anwendung/Engine/Transport (**MIT**) sowie
- [`rweijnen/bosch-bes3-reader`](https://github.com/rweijnen/bosch-bes3-reader) –
  Protokollkern (**MIT**), Adress-Registry als Forschungsdaten (**CC BY 4.0**).

Die Übernahme erfolgt mit Namensnennung gemäß den jeweiligen Lizenzen.
Der übrige Code dieses Projekts: **MIT**.

## Markenhinweis

„Bosch“, „BES3“ und „Smart System“ sind Marken der Robert Bosch GmbH.
Dieses Projekt ist inoffiziell, nicht-kommerziell und nicht mit der
Robert Bosch GmbH verbunden; die Verwendung der Bezeichnungen erfolgt
nur zur Beschreibung der Kompatibilität (nominative fair use).
