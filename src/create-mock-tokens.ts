// Mint 3 mock token (USDT, EURT, IDRT) dengan ISSUER terpisah sebagai issuer,
// supply masuk ke PLATFORM (yang nanti jadi distributor + LP).
//
// Idempotency on-chain: cek apakah platform sudah punya trustline ke
// asset (code, ISSUER). Sudah ada → skip token itu. Per-token, jadi kalau
// 2 sudah ada dan 1 belum, yang 1 doang yang di-mint.
//
// Jalankan: bun run src/create-mock-tokens.ts

import {
  Asset,
  Operation,
  TransactionBuilder,
  BASE_FEE,
  Memo,
} from "@stellar/stellar-sdk";
import {
  server,
  NETWORK_PASSPHRASE,
  PLATFORM_KEYPAIR,
  PLATFORM_ACCOUNT,
  ASSET_ISSUER_KEYPAIR,
  ASSET_ISSUER_ACCOUNT,
  MOCK_USDT,
  MOCK_EURT,
  MOCK_IDRT,
} from "./lib/swappiness-core";

const TOKENS: { asset: Asset; supply: string }[] = [
  { asset: MOCK_USDT, supply: "10000000" }, // 10 juta
  { asset: MOCK_EURT, supply: "10000000" }, // 10 juta
  { asset: MOCK_IDRT, supply: "100000000000" }, // 100 miliar
];

async function ensureAccountFunded(publicKey: string, label: string) {
  try {
    await server.loadAccount(publicKey);
  } catch (e: any) {
    if (e?.response?.status !== 404 && e?.name !== "NotFoundError") throw e;
    console.log(`  ${label} belum ada di ledger, fund via friendbot…`);
    const res = await fetch(`https://friendbot.stellar.org?addr=${publicKey}`);
    if (!res.ok) throw new Error(`Friendbot gagal: ${res.status} ${await res.text()}`);
  }
}

async function main() {
  console.log("Platform (distributor + LP):", PLATFORM_ACCOUNT);
  console.log("Issuer (cuma mint):         ", ASSET_ISSUER_ACCOUNT);

  await ensureAccountFunded(PLATFORM_ACCOUNT, "Platform");
  await ensureAccountFunded(ASSET_ISSUER_ACCOUNT, "Issuer");

  // Per-token: skip kalau platform sudah punya trustline ke asset itu.
  const platformAccount = await server.loadAccount(PLATFORM_ACCOUNT);
  const hasTrust = (asset: Asset) =>
    platformAccount.balances.some(
      (b: any) =>
        b.asset_code === asset.getCode() && b.asset_issuer === asset.getIssuer(),
    );

  const todo = TOKENS.filter((t) => {
    if (hasTrust(t.asset)) {
      console.log(`  ✓ ${t.asset.getCode()} sudah ter-mint, skip.`);
      return false;
    }
    return true;
  });
  if (todo.length === 0) {
    console.log("\nSemua mock token sudah ter-mint ke platform. Done.");
    return;
  }

  // Satu tx atomic: platform changeTrust + issuer payment ke platform.
  // Source berbeda → multi-sign platform + issuer.
  console.log("\nBuilding atomic mint transaction…");
  const builder = new TransactionBuilder(platformAccount, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  for (const t of todo) {
    builder.addOperation(
      Operation.changeTrust({ asset: t.asset, limit: "100000000000" }),
    );
  }
  for (const t of todo) {
    builder.addOperation(
      Operation.payment({
        source: ASSET_ISSUER_ACCOUNT,
        destination: PLATFORM_ACCOUNT,
        asset: t.asset,
        amount: t.supply,
      }),
    );
  }
  const tx = builder.addMemo(Memo.text("Mock tokens mint")).setTimeout(120).build();
  tx.sign(PLATFORM_KEYPAIR);
  tx.sign(ASSET_ISSUER_KEYPAIR);

  const res = await server.submitTransaction(tx);
  console.log("Mint tx hash:", res.hash);
  console.log(`Explorer: https://stellar.expert/explorer/testnet/tx/${res.hash}`);
  console.log("\nMock tokens siap di platform. Lanjut: bun run src/fill-liquidity.ts");
}

main().catch((e: any) => {
  const detail =
    e?.response?.data?.extras?.result_codes ?? e?.response?.data ?? e.message ?? e;
  console.error("Gagal:", detail);
  process.exit(1);
});
