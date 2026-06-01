// Cek pool yang dibuat oleh fill-liquidity.ts beneran ada & berisi.
// Query langsung Horizon, gak bergantung tampilan explorer.
//
// Jalankan: bun run src/verify-pools.ts

import {
  Asset,
  LiquidityPoolAsset,
  LiquidityPoolFeeV18,
  getLiquidityPoolId,
} from "@stellar/stellar-sdk";
import {
  server,
  PLATFORM_ACCOUNT,
  MOCK_USDT,
  MOCK_EURT,
  MOCK_IDRT,
} from "./lib/swappiness-core";

const pairs: { label: string; a: Asset; b: Asset }[] = [
  { label: "XLM/USDT", a: Asset.native(), b: MOCK_USDT },
  { label: "EURT/USDT", a: MOCK_EURT, b: MOCK_USDT },
  { label: "IDRT/USDT", a: MOCK_IDRT, b: MOCK_USDT },
];

async function main() {
  console.log("Platform:", PLATFORM_ACCOUNT);
  console.log("USDT issuer:", MOCK_USDT.getIssuer());
  console.log("EURT issuer:", MOCK_EURT.getIssuer());
  console.log("IDRT issuer:", MOCK_IDRT.getIssuer());
  console.log();

  for (const { label, a, b } of pairs) {
    const poolAsset = new LiquidityPoolAsset(a, b, LiquidityPoolFeeV18);
    const id = getLiquidityPoolId(
      "constant_product",
      poolAsset.getLiquidityPoolParameters(),
    ).toString("hex");
    try {
      const pool = await server.liquidityPools().liquidityPoolId(id).call();
      console.log(`${label}  id=${id.slice(0, 12)}…`);
      console.log(`  total_shares: ${pool.total_shares}`);
      for (const r of pool.reserves) {
        console.log(`  reserve     : ${r.amount} ${r.asset}`);
      }
    } catch (e: any) {
      if (e?.response?.status === 404) {
        console.log(`${label}  ❌ pool TIDAK ADA (id=${id.slice(0, 12)}…)`);
      } else {
        throw e;
      }
    }
    console.log();
  }
}

main().catch((e: any) => {
  console.error(e?.response?.data ?? e.message ?? e);
  process.exit(1);
});
