// Browser wallets (Phantom, Solflare, Backpack...) through the Wallet Standard: no wallet-specific code, and nothing
// is loaded from outside the site. A wallet only ever signs here; the site sends the transaction itself.

import { getWallets } from '@wallet-standard/app';
import { CLUSTER } from './chain-match.mjs';

const CHAIN = `solana:${CLUSTER}`;

const usable = (w) => Boolean(
  w.features?.['standard:connect'] && w.features?.['solana:signTransaction'] && w.chains?.some((c) => c.startsWith('solana:')),
);

/** The Solana wallets installed in this browser. `onChange` is called when one appears later. Returns a stop function. */
export function watchWallets(onChange) {
  const { get, on } = getWallets();
  const list = () => get().filter(usable).map((w) => ({ name: w.name, icon: w.icon, wallet: w }));
  onChange(list());
  const offRegister = on('register', () => onChange(list()));
  const offUnregister = on('unregister', () => onChange(list()));
  return () => { offRegister(); offUnregister(); };
}

/** Asks the wallet for an account. Resolves to what the game needs, or throws if the person says no. */
export async function connect({ wallet }, { onAccountChange } = {}) {
  const { accounts } = await wallet.features['standard:connect'].connect();
  const account = accounts.find((a) => a.chains?.includes(CHAIN)) || accounts[0];
  if (!account) throw new Error('The wallet did not share an account');

  const sign = wallet.features['solana:signTransaction'];
  const versions = sign.supportedTransactionVersions || ['legacy'];
  if (!versions.includes(0)) throw new Error(`${wallet.name} cannot sign the transactions Plut00 uses. Try Phantom or Solflare.`);

  const stop = wallet.features['standard:events']?.on('change', ({ accounts: next }) => {
    if (next && !next.some((a) => a.address === account.address)) onAccountChange?.(next[0]?.address || null);
  });

  return {
    name: wallet.name,
    icon: wallet.icon,
    address: account.address,
    async signTransaction(bytes) {
      const [result] = await sign.signTransaction({ account, transaction: bytes, chain: CHAIN });
      return result.signedTransaction;
    },
    async disconnect() {
      stop?.();
      await wallet.features['standard:disconnect']?.disconnect().catch(() => {});
    },
  };
}

export const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '');
