import type { ReactNode } from "react";

export const metadata = { title: "Ormythia Daily Airdrop", description: "Check in daily for the $ORM airdrop — paid at 00:00 UTC." };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, minHeight: "100vh", background: "#07111f", color: "#e8e6df", fontFamily: "system-ui, sans-serif" }}>
        {children}
      </body>
    </html>
  );
}
