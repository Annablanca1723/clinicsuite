import type { Metadata } from "next";
import { Suspense } from "react";
import "./globals.css";
import { FormGuard } from "@/components/form-guard";

export const metadata: Metadata = {
  title: "ClinicSuite",
  description: "Gestión integral para clínicas estéticas",
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="es">
      <body className="antialiased">
        <Suspense fallback={null}><FormGuard /></Suspense>
        {children}
      </body>
    </html>
  );
}
