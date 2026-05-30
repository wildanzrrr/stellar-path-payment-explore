// Copyright (c) 2026 wildanzrrr
//
// This software is released under the MIT License.
// https://opensource.org/licenses/MIT

import {
  Horizon,
  Asset,
  Keypair,
  TransactionBuilder,
  Networks,
  BASE_FEE,
  Operation,
  Memo,
} from "@stellar/stellar-sdk";
import {
  createTrustline,
  getAssetBalanceWithRefetch,
  getNativeAccountBalanceWithRefetch,
  loadAccountFromSecret,
  performPathPayment,
} from "./lib/utils";

const main = async () => {
  const horizonServer = new Horizon.Server(
    "https://horizon-testnet.stellar.org",
  );
  const USDC_ISSUER =
    "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
  const USDC_ASSET = new Asset("USDC", USDC_ISSUER);

  const { keypair: senderKP, account: senderAccount } =
    await loadAccountFromSecret(horizonServer, process.env.SENDER_SECRET!);
  const { keypair: receiverKP, account: receiverAccount } =
    await loadAccountFromSecret(horizonServer, process.env.RECEIVER_SECRET!);
  console.log("Sender account loaded:", senderAccount.accountId());
  console.log("Receiver account loaded:", receiverAccount.accountId());

  // Create a USDC trustline for the receiver
  console.log("Creating trustline for receiver to USDC...");
  const trustlineTxs = await createTrustline(
    horizonServer,
    Networks.TESTNET,
    receiverKP,
    receiverAccount,
    USDC_ASSET,
    "1000",
    "Create USDC trustline",
  );
  console.log("Trustline transactions submitted:", trustlineTxs);

  console.log("Fetching sender's current XLM balance...");
  const senderCurrentBalance = await getNativeAccountBalanceWithRefetch(
    horizonServer,
    senderKP.publicKey(),
  );
  console.log("Sender current XLM balance:", senderCurrentBalance);

  // Perform a path payment 100 XLM to 50 USDC and 50 XLM to 50 EURC
  console.log("Performing path payment from XLM to USDC...");
  const usdcPathPaymentTx = await performPathPayment(
    horizonServer,
    Networks.TESTNET,
    senderKP,
    senderAccount,
    receiverKP.publicKey(),
    Asset.native(),
    "500",
    USDC_ASSET,
    "50",
    "Path payment XLM to USDC",
  );
  console.log("Path payment transaction submitted:", usdcPathPaymentTx);

  console.log("Fetching sender's XLM balance after USDC path payment...");
  const senderBalanceAfterUSDC = await getNativeAccountBalanceWithRefetch(
    horizonServer,
    senderKP.publicKey(),
  );
  console.log(
    "Sender XLM balance after USDC path payment:",
    senderBalanceAfterUSDC,
  );

  const totalXLMSpent = (
    parseFloat(senderCurrentBalance) - parseFloat(senderBalanceAfterUSDC)
  ).toFixed(7);
  console.log("Total XLM spent for USDC path payment:", totalXLMSpent);

  console.log("Fetching receiver's USDC balance after USDC path payment...");
  const receiverUSDCBalance = await getAssetBalanceWithRefetch(
    horizonServer,
    receiverKP.publicKey(),
    USDC_ASSET,
  );
  console.log(
    "Receiver USDC balance after USDC path payment:",
    receiverUSDCBalance,
  );

  // Second path payment: receiver sends USDC back to sender, who receives XLM
  // USDC→XLM uses the same order book as XLM→USDC, so liquidity is guaranteed on testnet
  console.log(
    "Fetching receiver's XLM balance before USDC→XLM path payment...",
  );
  const receiverXLMBalanceBefore = await getNativeAccountBalanceWithRefetch(
    horizonServer,
    receiverKP.publicKey(),
  );
  console.log(
    "Receiver XLM balance before USDC→XLM path payment:",
    receiverXLMBalanceBefore,
  );

  console.log("Performing path payment from USDC to XLM...");
  const { account: receiverAccountRefreshed } = await loadAccountFromSecret(
    horizonServer,
    process.env.RECEIVER_SECRET!,
  );
  const xlmPathPaymentTx = await performPathPayment(
    horizonServer,
    Networks.TESTNET,
    receiverKP,
    receiverAccountRefreshed,
    senderKP.publicKey(),
    USDC_ASSET,
    "50",
    Asset.native(),
    "20",
    "Path payment USDC to XLM",
  );
  console.log("Path payment transaction submitted:", xlmPathPaymentTx);

  console.log(
    "Fetching receiver's USDC balance after USDC→XLM path payment...",
  );
  const receiverUSDCBalanceAfter = await getAssetBalanceWithRefetch(
    horizonServer,
    receiverKP.publicKey(),
    USDC_ASSET,
  );
  console.log(
    "Receiver USDC balance after USDC→XLM path payment:",
    receiverUSDCBalanceAfter,
  );

  const totalUSDCSpent = (
    parseFloat(receiverUSDCBalance) - parseFloat(receiverUSDCBalanceAfter)
  ).toFixed(7);
  console.log("Total USDC spent for XLM path payment:", totalUSDCSpent);
};

main();
