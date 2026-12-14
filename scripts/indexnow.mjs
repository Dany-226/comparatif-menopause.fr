// Signale à IndexNow (Bing, Yandex, Seznam, Naver…) les pages nouvelles ou modifiées.
// Lancé par .github/workflows/indexnow.yml après chaque envoi sur main.
//
// Principe : lire le plan du site en ligne, empreinter le texte de <main> de chaque page,
// comparer aux empreintes du passage précédent (fichier .indexnow/empreintes.json,
// conservé par le cache de GitHub Actions), n'envoyer que ce qui a changé.
// Sans empreintes précédentes (premier passage, cache expiré), tout est envoyé une fois.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const SITE = "https://comparatif-menopause.fr";
const HOTE = "comparatif-menopause.fr";
const CLE = "e5c02d4486fcda104951d18126ff2349";
const EMPLACEMENT_CLE = `${SITE}/${CLE}.txt`;
const FICHIER = ".indexnow/empreintes.json";
const ATTENTE_MAX_MS = 15 * 60 * 1000;

const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

async function lire(url) {
  const r = await fetch(`${url}${url.includes("?") ? "&" : "?"}_=${Date.now()}`, {
    headers: { "user-agent": "indexnow-comparatif-menopause" },
    cache: "no-store",
  });
  return { statut: r.status, texte: await r.text() };
}

// 1. Attendre que la clé soit en ligne (premier déploiement de ce fichier).
const debut = Date.now();
for (;;) {
  const { statut, texte } = await lire(EMPLACEMENT_CLE).catch(() => ({ statut: 0, texte: "" }));
  if (statut === 200 && texte.trim() === CLE) break;
  if (Date.now() - debut > ATTENTE_MAX_MS) {
    console.error(`Clé introuvable sur ${EMPLACEMENT_CLE} (statut ${statut}). Abandon.`);
    process.exit(1);
  }
  console.log(`Clé pas encore en ligne (statut ${statut}), nouvel essai dans 30 s.`);
  await dormir(30_000);
}

// 2. Plan du site en ligne.
const plan = await lire(`${SITE}/sitemap.xml`);
if (plan.statut !== 200) {
  console.error(`Plan du site illisible (statut ${plan.statut}).`);
  process.exit(1);
}
const adresses = [...plan.texte.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
console.log(`${adresses.length} adresses dans le plan du site.`);

// 3. Empreinte du contenu visible de chaque page (le texte de <main>, sans balises :
//    les chemins /_next/ qui changent à chaque construction ne comptent pas).
function empreinte(html) {
  const main = html.match(/<main[\s\S]*?<\/main>/i)?.[0] ?? html;
  const texte = main
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return createHash("sha256").update(texte).digest("hex");
}

const actuelles = {};
for (const url of adresses) {
  const { statut, texte } = await lire(url);
  if (statut !== 200) {
    console.warn(`Ignorée (statut ${statut}) : ${url}`);
    continue;
  }
  actuelles[url] = empreinte(texte);
}

let precedentes = null;
try {
  precedentes = JSON.parse(await readFile(FICHIER, "utf8"));
} catch {
  console.log("Pas d'empreintes précédentes : toutes les pages seront signalées.");
}

const aSignaler = Object.keys(actuelles).filter((u) => !precedentes || precedentes[u] !== actuelles[u]);
await mkdir(".indexnow", { recursive: true });

if (aSignaler.length === 0) {
  console.log("Aucune page nouvelle ou modifiée. Rien à signaler.");
  await writeFile(FICHIER, JSON.stringify(actuelles, null, 2));
  process.exit(0);
}

console.log(`${aSignaler.length} page(s) à signaler :\n${aSignaler.join("\n")}`);

// 4. Envoi (10 000 adresses au plus par requête ; on reste très en dessous).
const r = await fetch("https://api.indexnow.org/indexnow", {
  method: "POST",
  headers: { "content-type": "application/json; charset=utf-8" },
  body: JSON.stringify({ host: HOTE, key: CLE, keyLocation: EMPLACEMENT_CLE, urlList: aSignaler }),
});
const corps = await r.text();
console.log(`Réponse IndexNow : ${r.status} ${corps}`);

// 200 = reçu ; 202 = reçu, clé en cours de validation. Tout le reste est un échec :
// on ne sauvegarde pas les empreintes, pour renvoyer ces pages au prochain passage.
if (r.status !== 200 && r.status !== 202) process.exit(1);
await writeFile(FICHIER, JSON.stringify(actuelles, null, 2));
