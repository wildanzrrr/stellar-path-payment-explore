// CASE 2 — Submit transfer.
//
// Baca quote.json yang dibuat get-transfer-quote, bangun satu transaksi atomic
// berisi 3 pathPaymentStrictReceive + 1 op fee ke platform, tanda tangani,
// lalu broadcast ke Stellar testnet.
//
// Jalankan: bun run src/submit-transfer.ts

import { readFileSync } from "node:fs";
import {
  Keypair,
  TransactionBuilder,
  BASE_FEE,
  Memo,
} from "@stellar/stellar-sdk";
import {
  server,
  NETWORK_PASSPHRASE,
  buildPayoutOps,
  printQuote,
  type TransferQuote,
} from "./lib/swappiness-core";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Set ${name} di .env`);
  return v;
}

async function main() {
  const quote: TransferQuote = JSON.parse(readFileSync("quote.json", "utf8"));
  printQuote(quote);

  // 1) Tolak quote yang sudah kedaluwarsa.
  if (Date.now() > quote.expiresAt) {
    throw new Error(
      "Quote sudah kedaluwarsa. Jalankan ulang: bun run src/get-transfer-quote.ts",
    );
  }

  const sender = Keypair.fromSecret(requireEnv("SENDER_SECRET"));
  const account = await server.loadAccount(sender.publicKey());

  // 2) Pengecekan saldo XLM cukup untuk worst-case.
  const xlmBalance = Number(
    account.balances.find((b: any) => b.asset_type === "native")?.balance ?? "0",
  );
  if (Number(quote.totalSourceMax) > xlmBalance) {
    throw new Error(
      `Saldo XLM kurang: butuh max ${quote.totalSourceMax}, punya ${xlmBalance}`,
    );
  }
  console.log(
    `\nSaldo sender: ${xlmBalance} XLM (cukup, max ${quote.totalSourceMax}).`,
  );

  // 3) Bangun transaksi atomic: 3 payout + 1 fee, dalam satu tx.
  const builder = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  for (const op of buildPayoutOps(quote)) builder.addOperation(op);

  const tx = builder.addMemo(Memo.text("Swappiness payout")).setTimeout(120).build();

  // 4) Tanda tangani & broadcast.
  tx.sign(sender);
  console.log("\nBroadcasting…");
  const res = await server.submitTransaction(tx);

  console.log("Sukses. Hash:", res.hash);
  console.log(`Explorer: https://stellar.expert/explorer/testnet/tx/${res.hash}`);
}

main().catch((e: any) => {
  const detail =
    e?.response?.data?.extras?.result_codes ?? e?.response?.data ?? e.message ?? e;
  console.error("Submit gagal:", detail);
  // Hint singkat error umum:
  //   op_too_few_offers -> harga lewat sendMax (quote ulang / naikkan SLIPPAGE)
  //   op_no_trust       -> penerima belum punya trustline (re-run quote, ada pre-flight)
  //   op_underfunded    -> saldo XLM tidak cukup
  //   tx_bad_seq        -> sequence usang, jalankan ulang
  process.exit(1);
});
