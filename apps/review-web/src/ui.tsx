export function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string | undefined; tone?: 'warn' | 'bad' | 'good' | undefined }) {
  return (
    <div className={`stat ${tone ?? ''}`}>
      <div className="l">{label}</div>
      <div className="v">{value}</div>
      {sub && <div className="s">{sub}</div>}
    </div>
  );
}
