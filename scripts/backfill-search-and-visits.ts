import { initializeApp } from "firebase/app";
import { getFirestore, collection, getDocs, writeBatch, doc } from "firebase/firestore";
import { normalizePersonName, buildSearchTokens } from "../constants";

try {
  process.loadEnvFile();
} catch {
  // Rely on process.env if .env is not present
}

const applyChanges = process.argv.includes("--apply");

const firebaseConfig = {
  apiKey: process.env.VITE_FIREBASE_API_KEY,
  authDomain: process.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: process.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.VITE_FIREBASE_APP_ID,
};

if (!firebaseConfig.apiKey || !firebaseConfig.projectId) {
  console.error("Faltan variables VITE_FIREBASE_API_KEY / VITE_FIREBASE_PROJECT_ID en .env");
  process.exit(1);
}

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);

async function commitInChunks(ops: Array<(batch: ReturnType<typeof writeBatch>) => void>) {
  const CHUNK_SIZE = 400;
  for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
    const batch = writeBatch(db);
    ops.slice(i, i + CHUNK_SIZE).forEach((op) => op(batch));
    await batch.commit();
    console.log(`  Committed batch ${Math.floor(i / CHUNK_SIZE) + 1} (${Math.min(i + CHUNK_SIZE, ops.length)}/${ops.length})`);
  }
}

async function main() {
  console.log(`Backfill mode: ${applyChanges ? "APPLY (writing to Firestore)" : "DRY RUN (read-only preview)"}`);

  const [clientsSnap, supervisorsSnap, visitsSnap] = await Promise.all([
    getDocs(collection(db, "clients")),
    getDocs(collection(db, "supervisors")),
    getDocs(collection(db, "visits")),
  ]);

  const clientFinMap = new Map<string, string>();
  const supFinMap = new Map<string, string>();

  supervisorsSnap.forEach((d) => {
    const finId = d.data()?.financieraId;
    if (finId) supFinMap.set(d.id, finId);
  });

  const clientOps: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
  clientsSnap.forEach((d) => {
    const data = d.data() as any;
    if (data.financieraId) clientFinMap.set(d.id, data.financieraId);

    const hasTokens = Array.isArray(data.searchTokens) && data.searchTokens.length > 0;
    const expectedNorm = normalizePersonName(data.name);
    const needsNorm = data.nameNormalized !== expectedNorm;

    if (!hasTokens || needsNorm) {
      const searchTokens = buildSearchTokens({
        id: d.id,
        name: data.name,
        cellphone: data.cellphone,
        address: data.address,
        avalName: data.avalName,
        avales: data.avales,
      });
      clientOps.push((batch) =>
        batch.update(doc(db, "clients", d.id), {
          nameNormalized: expectedNorm,
          searchTokens,
        })
      );
    }
  });

  const visitOps: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
  let unresolvedVisits = 0;
  visitsSnap.forEach((d) => {
    const data = d.data() as any;
    if (data.financieraId) return;
    const resolvedFin = clientFinMap.get(data.clientId) || supFinMap.get(data.supervisorId) || "";
    if (!resolvedFin) {
      unresolvedVisits++;
      return;
    }
    visitOps.push((batch) =>
      batch.update(doc(db, "visits", d.id), {
        financieraId: resolvedFin,
      })
    );
  });

  console.log(`Clients scanned: ${clientsSnap.size} | Clients needing searchTokens/nameNormalized: ${clientOps.length}`);
  console.log(`Visits scanned: ${visitsSnap.size} | Visits needing financieraId: ${visitOps.length} | Unresolved: ${unresolvedVisits}`);

  if (!applyChanges) {
    console.log("Dry run complete. Run with --apply to write these non-destructive updates.");
    return;
  }

  if (clientOps.length > 0) {
    console.log("Updating clients...");
    await commitInChunks(clientOps);
  }
  if (visitOps.length > 0) {
    console.log("Updating visits...");
    await commitInChunks(visitOps);
  }
  console.log("Backfill finished cleanly.");
}

main().catch((err) => {
  console.error("Backfill error:", err);
  process.exit(1);
});
