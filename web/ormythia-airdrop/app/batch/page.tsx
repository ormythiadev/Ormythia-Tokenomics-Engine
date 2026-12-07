// /batch — admin tool: send $ORM to many wallets at once, approved in your own wallet.
import WalletProviders from "../../components/WalletProviders";
import BatchSend from "../../components/BatchSend";

export const metadata = { title: "Ormythia — Batch $ORM sender", robots: { index: false } };

export default function BatchPage() {
  return (
    <main>
      <WalletProviders>
        <BatchSend />
      </WalletProviders>
    </main>
  );
}
