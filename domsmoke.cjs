// Temporärer DOM-Stub-Smoke-Test (wird nach Ausführung gelöscht).
// Simuliert document/window/navigator in Node, lädt app.js (initBrowser läuft
// durch) und prüft: neutraler Erstzustand, Demo-Befüllung, Reset – ohne Exceptions.
const elements = {};
function fakeEl(id) {
  const el = {
    id,
    textContent: "",
    className: "",
    value: "",
    style: {},
    disabled: false,
    checked: true,
    dataset: {},
    children: [],
    childNodes: [],
    firstChild: null,
    scrollTop: 0,
    scrollHeight: 0,
    appendChild(child) { this.children.push(child); this.childNodes.push(child); this.firstChild = this.children[0] || null; return child; },
    removeChild() { return null; },
    addEventListener() {},
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    showModal() {},
    close() {},
    closest: () => null
  };
  let html = "";
  Object.defineProperty(el, "innerHTML", {
    get: () => html,
    set(v) {
      html = v;
      if (v === "") {
        el.children = [];
        el.childNodes = [];
        el.firstChild = null;
      }
    }
  });
  return el;
}
global.document = {
  readyState: "complete",
  getElementById(id) { if (!elements[id]) elements[id] = fakeEl(id); return elements[id]; },
  querySelectorAll() { return []; },
  createElement(tag) { return fakeEl("el-" + tag + "-" + Math.random().toString(36).slice(2)); },
  addEventListener() {}
};
global.window = { addEventListener() {}, print() {} };
global.navigator = {};
global.Blob = class Blob { constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; } };
global.URL = { createObjectURL: () => "blob:x", revokeObjectURL() {} };

const A = require("./app.js"); // initBrowser läuft hier automatisch (readyState=complete)

function assert(name, cond) {
  if (!cond) { console.error("  FEHLER  " + name); process.exitCode = 1; }
  else console.log("  OK  " + name);
}

console.log("== DOM-Stub-Smoke-Test ==");

// 1) Neutraler Erstzustand nach initBrowser
assert("Übersicht: Gesamtstrecke zeigt Platzhalter", elements["ovTotalDistance"].textContent === "-- km");
assert("Übersicht: SoC zeigt -- %", elements["ovBatterySoc"].textContent === "-- %");
assert("Übersicht: SoH-Badge -- %", elements["ovSohBadge"].textContent === "SoH: -- %");
assert("Übersicht: Kapazität Platzhalter", elements["ovCapacity"].textContent.includes("Kapazität: –"));
assert("Statistik: seit –", elements["stSince"].textContent === "seit: –");
assert("Statistik: kWh Platzhalter", elements["stModeEnergy"].textContent === "-- kWh");
assert("Statistik: Wh/km Platzhalter", elements["stAvgConsumption"].textContent === "-- Wh/km");
assert("Systemdaten: Marke –", elements["bkBrandModel"].textContent === "–");
assert("Header neutral", elements["hdrTitle"].textContent === "eBike-Werkstattbericht");

// 2) Demo-Befüllung über die echte Pipeline (applyDecodedFrame → renderAll/renderDiag)
const cfg = JSON.parse(JSON.stringify(A.DEFAULT_PROTOCOL_MAP.frame));
const demos = A.buildDemoPayloads();
for (const key of ["0x21", "0x22", "0x23", "0x31", "0x32", "0x33", "0x34", "0x35", "0x36"]) {
  const frame = A.buildFrame(parseInt(key, 16), demos[key], cfg);
  const asm = new A.FrameAssembler(cfg);
  const frames = [];
  for (let i = 0; i < frame.length; i += 4) frames.push(...asm.feed(frame.subarray(i, i + 4)));
  A.applyDecodedFrame(A.parseBoschFrame(frames[0], A.DEFAULT_PROTOCOL_MAP));
}
assert("Nach Demo: Gesamtstrecke keine Platzhalter mehr", elements["ovTotalDistance"].textContent !== "-- km");
assert("Nach Demo: SoC konkret", elements["ovTotalDistance"].textContent.includes("2.840") || elements["ovTotalDistance"].textContent.includes("2840"));
assert("Nach Demo: SoH-Badge konkret", elements["ovSohBadge"].textContent === "SoH: 89 %");
assert("Nach Demo: Kapazität gefüllt", elements["ovCapacity"].textContent.includes("460") && elements["ovCapacity"].textContent.includes("500"));
assert("Nach Demo: Statistik kWh gefüllt", elements["stModeEnergy"].textContent.includes("21,78"));
assert("Nach Demo: Statistik Zeiten gefüllt", elements["stTotalHours"].textContent.includes("18"));
assert("Nach Demo: Marke GENERIC", elements["bkBrandModel"].textContent === "GENERIC Demo Model");
assert("Nach Demo: max. Speed 25 km/h", elements["bkMaxSpeed"].textContent === "25 km/h");
assert("Nach Demo: Fehlerzusammenfassung", elements["ovErrors"].textContent === "1 aktiv · 3 historisch");
assert("Nach Demo: Header zeigt Marke", elements["hdrTitle"].textContent === "eBike-Bericht · GENERIC");
assert("Nach Demo: Modus-Grid gerendert", elements["gridDist"].children.length === 6);
assert("Nach Demo: Balken gerendert", elements["barDist"].children.length > 0);
assert("Nach Demo: Software auto gefüllt", elements["ovSoftware"].textContent.startsWith("FW v"));

// 3) Reset (resetDiagState + neutraler Report + renderAll)
A.appState.report = A.getDefaultReport();
A.resetDiagState();
assert("Reset: Live-Werte leer", A.appState.diag.battery.soh === null);
assert("Reset: Report neutral", A.appState.report.overview.totalDistanceKm === null);

// 4) Echte BES3-Pipeline über den Mock-Transport (bes3.js):
//    MCSP-Frames → Protobuf-Decoder → applyBes3Result → Dashboard-Elemente
const B = require("./bes3.js");
const bes3Data = B.bes3CreateDemoData();
const bes3Mock = new B.Bes3MockTransport(bes3Data, () => {});
const bes3Engine = new B.Bes3Engine(bes3Mock, () => {});
(async () => {
  await bes3Mock.open();
  const bes3Res = await bes3Engine.readDashboard();
  A.applyBes3Result(bes3Res);
  assert("BES3: SoH-Badge konkret (95 %)", elements["ovSohBadge"].textContent === "SoH: 95 %");
  assert("BES3: Gesamtstrecke 1022,39 km", elements["ovTotalDistance"].textContent.includes("1.022,39"));
  assert("BES3: Kapazität Rest/Voll + Design", elements["ovCapacity"].textContent.includes("726") && elements["ovCapacity"].textContent.includes("20 Ah"));
  assert("BES3: max. Speed 25 km/h", elements["bkMaxSpeed"].textContent === "25 km/h");
  assert("BES3: Fehlerspeicher 1 Warnung", elements["ovErrors"].textContent === "1 Warn.");
  assert("BES3: Header mit Rahmenhersteller", elements["hdrTitle"].textContent === "eBike-Bericht · Demo Bikes");
  assert("BES3: Statistik kWh gefüllt", elements["stModeEnergy"].textContent.includes("5,02"));
  assert("BES3: Betriebszeiten gefüllt (143 h)", elements["stTotalHours"].textContent.includes("143"));
  assert("BES3: Serviceintervall gefüllt", elements["ovServiceInterval"].textContent.includes("278 km"));
  console.log("DOM-Stub-Smoke-Test abgeschlossen.");
  process.exit(process.exitCode === 1 ? 1 : 0);
})().catch((e) => {
  console.error("BES3-Smoke-FEHLER:", e);
  process.exit(1);
});
