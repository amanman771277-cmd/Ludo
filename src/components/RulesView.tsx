import type { SystemConfig } from '../shared/types';

export function RulesView({ config }: { config: SystemConfig }) {
  const commissionPct = Math.round(config.commissionRate * 100);
  const examplePool = 200;
  const exampleFee = Math.round(examplePool * config.commissionRate);
  const exampleWin = examplePool - exampleFee;

  return (
    <section className="mx-auto max-w-[960px] space-y-6 px-6 py-8">
      <div className="border-b border-white/10 pb-5">
        <h1 className="font-display text-2xl font-bold text-[#F3F6F4] sm:text-3xl">
          House Rules &amp; Payout Mechanics
        </h1>
        <p className="mt-1 text-sm text-[#A3B3AA]">
          Standard 2-player head-to-head Ludo rules, escrow settlement, and ETB verification policies.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <div className="rounded-2xl border border-white/10 bg-[#13201A] p-6 space-y-3">
          <h2 className="font-display text-lg font-semibold text-[#D4AF37]">
            01. 2-Player Diagonal Board
          </h2>
          <p className="text-sm leading-relaxed text-[#CBD5CF]">
            Matches use a classic 4-color 15×15 board with players seated diagonally opposite:
            Player 1 in Red (bottom-left) and Player 2 in Yellow (top-right).
          </p>
          <ul className="space-y-1.5 text-xs text-[#A3B3AA]">
            <li>· Roll a 6 to deploy a token from your corner yard onto your colored start square.</li>
            <li>· Rolling a 6, capturing an opponent, or finishing a token grants a bonus roll.</li>
            <li>· Three consecutive 6s forfeit the turn automatically.</li>
            <li>· 8 Star squares (4 start tiles + 4 star tiles) are Safe Zones where no captures occur.</li>
            <li>· Exact roll is required to enter the center Home triangle.</li>
          </ul>
        </div>

        <div className="rounded-2xl border border-white/10 bg-[#13201A] p-6 space-y-3">
          <h2 className="font-display text-lg font-semibold text-[#D4AF37]">
            02. Stakes &amp; {commissionPct}% Commission
          </h2>
          <p className="text-sm leading-relaxed text-[#CBD5CF]">
            Both players lock identical stakes on the server when a Play Request is accepted.
          </p>
          <div className="rounded-xl border border-white/10 bg-[#0E1814] p-4 font-mono text-xs space-y-1.5 tabular-nums">
            <div className="flex justify-between text-[#CBD5CF]">
              <span>Example Match (100 ETB × 2)</span>
              <span>{examplePool} ETB Pool</span>
            </div>
            <div className="flex justify-between text-[#8E9F96]">
              <span>Platform Commission ({commissionPct}%)</span>
              <span>-{exampleFee} ETB</span>
            </div>
            <div className="flex justify-between border-t border-white/10 pt-1.5 font-bold text-[#4ADE80]">
              <span>Credited to Winner Wallet</span>
              <span>+{exampleWin} ETB</span>
            </div>
          </div>
        </div>

        <div className="rounded-2xl border border-white/10 bg-[#13201A] p-6 space-y-3">
          <h2 className="font-display text-lg font-semibold text-[#D4AF37]">
            03. Screenshot OCR &amp; Duplicate Guard
          </h2>
          <p className="text-sm leading-relaxed text-[#CBD5CF]">
            Minimum deposit is {config.minDepositETB} ETB (up to{' '}
            {config.maxDepositETB.toLocaleString()} ETB). Uploaded Telebirr, CBE Birr, or bank
            screenshots are scanned server-side for Transaction Code and Amount, checked against
            previously used codes to prevent reuse, and queued for Admin approval.
          </p>
        </div>

        <div className="rounded-2xl border border-white/10 bg-[#13201A] p-6 space-y-3">
          <h2 className="font-display text-lg font-semibold text-[#D4AF37]">
            04. 2-Hour Withdrawal Cooldown
          </h2>
          <p className="text-sm leading-relaxed text-[#CBD5CF]">
            After each approved deposit, a strict 2-hour countdown timer begins on your account.
            Withdrawals unlock automatically once the countdown reaches 00:00:00 and are processed
            by platform operations from the Pending queue.
          </p>
        </div>
      </div>
    </section>
  );
}
