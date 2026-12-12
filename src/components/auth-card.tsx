export function AuthCard({ title, subtitle, error, children }: { title: string; subtitle?: string; error?: string; children: React.ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-brand-50 p-4">
      <div className="card w-full max-w-sm space-y-4">
        <div>
          <div className="text-xl font-semibold text-brand-900">ClinicSuite</div>
          <p className="text-sm font-medium text-stone-700">{title}</p>
          {subtitle && <p className="text-sm text-stone-500">{subtitle}</p>}
        </div>
        {error && <div data-testid="flash-error" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800">{error}</div>}
        {children}
      </div>
    </main>
  );
}
