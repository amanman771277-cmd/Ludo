import { useI18n } from '../i18n/LanguageContext';
import { calculateMatchEconomics } from '../shared/feeCalculator';
import type { SystemConfig } from '../shared/types';

export function RulesView({ config }: { config: SystemConfig }) {
  const { copy } = useI18n();
  const example = calculateMatchEconomics(100, config.commissionRate);
  const commissionPct = example.commissionPercent;
  const examplePool = example.poolETB;
  const exampleFee = example.commissionETB;
  const exampleWin = example.winnerPayoutETB;

  return (
    <section className="mx-auto max-w-[960px] space-y-6 px-4 sm:px-6 py-6 sm:py-8">
      <div className="border-b border-white/10 pb-5">
        <h1 className="font-display text-2xl font-bold text-[#F3F6F4] sm:text-3xl">
          {copy.rules.title}
        </h1>
        <p className="mt-1 text-sm text-[#A3B3AA]">{copy.rules.subtitle}</p>
      </div>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <div className="rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6 space-y-3">
          <h2 className="font-display text-lg font-semibold text-[#D4AF37]">
            {copy.rules.sec1Title}
          </h2>
          <p className="text-sm leading-relaxed text-[#CBD5CF]">{copy.rules.sec1Body}</p>
          <ul className="space-y-1.5 text-xs text-[#A3B3AA]">
            {copy.rules.sec1Bullets.map((bullet, idx) => (
              <li key={idx}>· {bullet}</li>
            ))}
          </ul>
        </div>

        <div className="rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6 space-y-3">
          <h2 className="font-display text-lg font-semibold text-[#D4AF37]">
            {copy.rules.sec2TitlePrefix} {commissionPct}% {copy.rules.sec2TitleSuffix}
          </h2>
          <p className="text-sm leading-relaxed text-[#CBD5CF]">{copy.rules.sec2Body}</p>
          <div className="rounded-xl border border-white/10 bg-[#0E1814] p-4 font-mono text-xs space-y-1.5 tabular-nums">
            <div className="flex justify-between gap-2 text-[#CBD5CF]">
              <span>{copy.rules.sec2ExampleMatch}</span>
              <span className="shrink-0">
                {examplePool} {copy.rules.sec2PoolSuffix}
              </span>
            </div>
            <div className="flex justify-between gap-2 text-[#8E9F96]">
              <span>
                {copy.rules.sec2CommissionPrefix} ({commissionPct}%)
              </span>
              <span className="shrink-0">-{exampleFee} ETB</span>
            </div>
            <div className="flex justify-between gap-2 border-t border-white/10 pt-1.5 font-bold text-[#4ADE80]">
              <span>{copy.rules.sec2Credited}</span>
              <span className="shrink-0">+{exampleWin} ETB</span>
            </div>
          </div>
        </div>

        <div className="rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6 space-y-3">
          <h2 className="font-display text-lg font-semibold text-[#D4AF37]">
            {copy.rules.sec3Title}
          </h2>
          <p className="text-sm leading-relaxed text-[#CBD5CF]">
            {copy.rules.sec3Body1} {config.minDepositETB} ETB ({copy.rules.sec3Body2}{' '}
            {config.maxDepositETB.toLocaleString()} ETB). {copy.rules.sec3Body3}
          </p>
        </div>

        <div className="rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6 space-y-3">
          <h2 className="font-display text-lg font-semibold text-[#D4AF37]">
            {copy.rules.sec4Title}
          </h2>
          <p className="text-sm leading-relaxed text-[#CBD5CF]">{copy.rules.sec4Body}</p>
        </div>
      </div>
    </section>
  );
}
