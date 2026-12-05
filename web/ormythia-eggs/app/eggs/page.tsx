// Example page: https://ormythia.fun/eggs (Next.js App Router).
import WalletProviders from "../../components/WalletProviders";
import EggShop from "../../components/EggShop";

export const metadata = { title: "Ormythia Eggs" };

export default function EggsPage() {
  return (
    <main style={{ padding: "40px 16px" }}>
      <WalletProviders>
        <EggShop />
      </WalletProviders>
    </main>
  );
}
