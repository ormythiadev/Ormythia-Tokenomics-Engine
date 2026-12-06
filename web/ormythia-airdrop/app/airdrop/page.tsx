// Example page: https://ormythia.fun/airdrop (Next.js App Router).
import WalletProviders from "../../components/WalletProviders";
import DailyCheckIn from "../../components/DailyCheckIn";

export const metadata = { title: "Ormythia Daily Airdrop" };

export default function AirdropPage() {
  return (
    <main style={{ padding: "40px 16px" }}>
      <WalletProviders>
        <DailyCheckIn />
      </WalletProviders>
    </main>
  );
}
