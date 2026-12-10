import { ensureBrain, memoryEngineMode, stopBrains } from "../brain";
import { consolidateMemScenes } from "../native-brain";
import { migrate, closeDatabasePools, closeOrgPool } from "../db";
import { closeWriteCoordinator } from "../write-coordination";
import { verifyWorkerIsolation } from "../worker-preflight";
import { runDreamCycle } from "../dream/reconcile";
import { requireHostedWriteAccess } from "../billing";
import { listOrgs, withOrg } from "../orgs";
import { normalizeToken } from "../policies";
import { reflexClient } from "../reflex/client";

export async function main() {
  console.error("[dream] migrating gateway db...");
  await migrate();
  const orgs = await listOrgs();
  const results: any[] = [];
  for (const org of orgs) {
    const token = normalizeToken({ name: "dream", orgId: org.id, role: "owner" });
    let result;
    try {
      result = await withOrg(org, token, async () => {
        let memScenes: { scenesConsolidated: number; cellsProcessed: number; supersededFacts: number } | undefined;
        if (memoryEngineMode() === "native") {
          await ensureBrain(org);
          memScenes = await consolidateMemScenes(org);
        }
        if (!org.policies.jevProcessing || !org.policies.jevMayPropose || !reflexClient().available()) {
          return { ok: true, stats: { skipped: 1, ...(memScenes ? { memScenes: memScenes.scenesConsolidated } : {}) } };
        }
        try { await requireHostedWriteAccess(token); }
        catch { return { ok: true, stats: { skipped: 1, ...(memScenes ? { memScenes: memScenes.scenesConsolidated } : {}) } }; }
        console.error(`[dream] org ${org.id} ${org.slug}`);
        await ensureBrain(org);
        const cycle = await runDreamCycle();
        return memScenes ? { ...cycle, memScenes } : cycle;
      });
    } finally {
      await closeOrgPool(org.dataDb);
      if (org.brainDb !== org.dataDb) await closeOrgPool(org.brainDb);
    }
    results.push({ orgId: org.id, ...result });
    if (!result.ok) process.exitCode = 1;
  }
  console.log(JSON.stringify(results));
}

if (import.meta.main) {
  try {
    if (memoryEngineMode() === "gbrain") await verifyWorkerIsolation();
    await main();
  } finally { await stopBrains(); await closeWriteCoordinator(); await closeDatabasePools(); }
}
