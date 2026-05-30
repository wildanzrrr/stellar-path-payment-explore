// Copyright (c) 2026 wildanzrrr
//
// This software is released under the MIT License.
// https://opensource.org/licenses/MIT

import {
  Horizon,
  Asset,
  Keypair,
  TransactionBuilder,
  BASE_FEE,
  Operation,
  Memo,
} from "@stellar/stellar-sdk";

export const loadAccountFromSecret = async (
  horizonServer: Horizon.Server,
  secret: string,
): Promise<{ keypair: Keypair; account: Horizon.AccountResponse }> => {
  const keypair = Keypair.fromSecret(secret);
  const account = await horizonServer.loadAccount(keypair.publicKey());
  return { keypair, account };
};

export const createTrustline = async (
  horizonServer: Horizon.Server,
  networkPassphrase: string,
  keypair: Keypair,
  account: Horizon.AccountResponse,
  asset: Asset,
  limit: string,
  memoText: string,
): Promise<string> => {
  const trustlineTx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(
      Operation.changeTrust({
        asset,
        limit,
      }),
    )
    .addMemo(Memo.text(memoText))
    .setTimeout(30)
    .build();

  trustlineTx.sign(keypair);
  const response = await horizonServer.submitTransaction(trustlineTx);
  return response.hash;
};

export const performPathPayment = async (
  horizonServer: Horizon.Server,
  networkPassphrase: string,
  senderKeypair: Keypair,
  senderAccount: Horizon.AccountResponse,
  receiverPublicKey: string,
  sendAsset: Asset,
  sendMax: string,
  destAsset: Asset,
  destAmount: string,
  memoText: string,
): Promise<string> => {
  const pathPaymentTx = new TransactionBuilder(senderAccount, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(
      Operation.pathPaymentStrictReceive({
        sendAsset: sendAsset.isNative() ? Asset.native() : sendAsset,
        sendMax,
        destAsset: destAsset.isNative() ? Asset.native() : destAsset,
        destAmount,
        destination: receiverPublicKey,
      }),
    )
    .addMemo(Memo.text(memoText))
    .setTimeout(30)
    .build();

  pathPaymentTx.sign(senderKeypair);
  const response = await horizonServer.submitTransaction(pathPaymentTx);
  return response.hash;
};

export const getNativeAccountBalanceWithRefetch = async (
  horizonServer: Horizon.Server,
  accountId: string,
): Promise<string> => {
  const account = await horizonServer.loadAccount(accountId);
  const nativeBalance = account.balances.find(
    (balance) => balance.asset_type === "native",
  )?.balance;
  return nativeBalance || "0";
};

export const getAssetBalanceWithRefetch = async (
  horizonServer: Horizon.Server,
  accountId: string,
  asset: Asset,
): Promise<string> => {
  const account = await horizonServer.loadAccount(accountId);
  const tokenBalance = account.balances.find(
    (balance: any) =>
      balance.asset_code === asset.code &&
      balance.asset_issuer === asset.issuer,
  )?.balance;
  return tokenBalance || "0";
};
