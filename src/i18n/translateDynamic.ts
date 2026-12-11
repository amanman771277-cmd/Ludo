export type AppLanguage = 'am' | 'en';

export function translateStatusLabel(status: string, lang: AppLanguage): string {
  if (lang === 'en') {
    if (status === 'Approved') return 'Sent';
    return status;
  }
  switch (status) {
    case 'Pending Review':
      return 'በመጠባበቅ ላይ';
    case 'Verified':
      return 'ተረጋግጧል';
    case 'Rejected':
      return 'ውድቅ ተደርጓል';
    case 'Pending':
      return 'በመጠባበቅ ላይ';
    case 'Approved':
    case 'Sent':
      return 'ተልኳል';
    case 'Expired / Refunded':
      return 'ጊዜው አልፎ ተመልሷል';
    case 'Refunded':
      return 'ተመልሷል';
    case 'Credited':
      return 'ገብቷል';
    case 'Locked':
      return 'ተቆልፏል';
    case 'Completed':
      return 'ተጠናቋል';
    case 'active':
      return 'ንቁ';
    case 'suspended':
      return 'ታግዷል';
    case 'High':
      return 'ከፍተኛ';
    case 'Medium':
      return 'መካከለኛ';
    case 'Low':
      return 'ዝቅተኛ';
    default:
      return status;
  }
}

export function translateChannelLabel(channel: string, lang: AppLanguage): string {
  if (lang === 'en') return channel;
  if (channel === 'Bank Transfer') return 'የባንክ ዝውውር';
  if (channel === 'CBE Bank') return 'CBE ባንክ';
  if (channel === 'Awash Bank') return 'አዋሽ ባንክ';
  return channel;
}

export function translateDynamicText(text: string, lang: AppLanguage): string {
  if (lang === 'en' || !text) return text;

  const trimmed = text.trim();

  // Exact common server / Firebase messages
  const exactMap: Record<string, string> = {
    'Please sign in with your phone number and password.': 'እባክዎ በስልክ ቁጥርዎ እና በይለፍ ቃልዎ ይግቡ።',
    'Invalid phone number or password.': 'ስልክ ቁጥር ወይም የይለፍ ቃል ትክክል አይደለም።',
    'Account is suspended.': 'መለያዎ ታግዷል።',
    'Admin authentication required.': 'የአስተዳዳሪ መግቢያ ያስፈልጋል።',
    'This CBE / Telebirr Transaction ID has already been used.': 'ይህ የCBE / Telebirr መለያ ቁጥር ቀደም ብሎ ጥቅም ላይ ውሏል።',
    'Please enter a valid CBE FT Number or Telebirr Transaction Reference ID.':
      'እባክዎ ትክክለኛ የCBE FT ወይም የTelebirr የትራንዛክሽን መለያ ቁጥር ያስገቡ።',
    '2-hour withdrawal cooldown is still active after your latest deposit.':
      'ገንዘብ ካስገቡ በኋላ ያለው የ2 ሰዓት የማውጫ ገደብ ገና አላለቀም።',
    'Insufficient available balance.': 'በቂ ቀሪ ሂሳብ የለዎትም።',
    'Please enter a valid payout phone number or bank account.':
      'እባክዎ ትክክለኛ የመቀበያ ስልክ ቁጥር ወይም የባንክ አካውንት ያስገቡ።',
    'Please enter a valid account holder full name.':
      'እባክዎ ትክክለኛ የአካውንት ባለቤት ሙሉ ስም ያስገቡ።',
    'Please enter a valid Ethiopian phone number (e.g. 0911223344).':
      'እባክዎ ትክክለኛ የኢትዮጵያ ስልክ ቁጥር ያስገቡ (ምሳሌ፡ 0911223344)።',
    'Please enter your full name (at least 2 characters).':
      'እባክዎ ሙሉ ስምዎን ያስገቡ (ቢያንስ 2 ፊደላት)።',
    'This phone number is already linked to another account. Only one account per phone number is allowed.':
      'ይህ ስልክ ቁጥር ቀደም ብሎ ከሌላ መለያ ጋር ተገናኝቷል። በአንድ ስልክ አንድ መለያ ብቻ ይፈቀዳል።',
    'Username must be at least 2 characters.': 'የተጫዋች ስም ቢያንስ 2 ፊደላት መሆን አለበት።',
    'Selected player is no longer online.': 'የመረጡት ተጫዋች ከመስመር ወጥቷል።',
    'Invalid stake tier selected.': 'ልክ ያልሆነ የመደብ ደረጃ ተመርጧል።',
    'Finish or forfeit your current match first.': 'መጀመሪያ አሁን ያሉበትን ጨዋታ ይጨርሱ ወይም ይልቀቁ።',
    'You are already in an active match.': 'ቀድሞውኑ በንቁ ጨዋታ ውስጥ ነዎት።',
    'Welcome lounge starter balance': 'የእንኳን ደህና መጡ መጀመሪያ ቀሪ ሂሳብ',
    'Free practice match started vs Addis Club Bot (0 ETB)':
      'ነጻ ከAddis Club Bot ጋር ጨዋታ ተጀምሯል (0 ETB)',
    'Free 2-player practice match started vs Addis Club Bots (0 ETB)':
      'ነጻ የ2-ተጫዋቾች ከAddis Club Bots ጋር ጨዋታ ተጀምሯል (0 ETB)',
    'Free 3-player practice match started vs Addis Club Bots (0 ETB)':
      'ነጻ የ3-ተጫዋቾች ከAddis Club Bots ጋር ጨዋታ ተጀምሯል (0 ETB)',
    'Free 4-player practice match started vs Addis Club Bots (0 ETB)':
      'ነጻ የ4-ተጫዋቾች ከAddis Club Bots ጋር ጨዋታ ተጀምሯል (0 ETB)',
    'Rolled three 6s in a row — passing turn': 'በተከታታይ ሶስት 6 ወጥቷል — ተራው ያልፋል',
    'Turn timed out (20s) — passing turn': 'የ20 ሰከንድ ጊዜ አልቋል — ተራው ወደ ቀጣዩ ተጫዋች አልፏል',
    'Won by opponent disconnect timeout': 'ተቃዋሚው በ30 ሰከንድ ባለመመለሱ አሸንፏል',
    'Won by opponent forfeit': 'ተቃዋሚው ጨዋታውን በመልቀቁ አሸንፏል',
    'Your account state was updated by platform operations.': 'የመለያ ሁኔታዎ በአስተዳዳሪ ተዘምኗል።',
    'Google sign-in was cancelled before completion.': 'በGoogle መግባት ከመጠናቀቁ በፊት ተቋርጧል።',
    'Popup window was closed before completing Google sign-in.':
      'የGoogle መግቢያ መስኮት ሳይጠናቀቅ ተዘግቷል።',
    'Deposit has already been reviewed.': 'ይህ ማስገቢያ ቀደም ብሎ ተገምግሟል።',
    'Deposit record not found.': 'የማስገቢያ መዝገቡ አልተገኘም።',
    'Withdrawal request not found.': 'የማውጣት ጥያቄው አልተገኘም።',
    'Withdrawal request already processed.': 'የማውጣት ጥያቄው ቀደም ብሎ ተስተናግዷል።',
    'Network error while connecting to Firebase.': 'ከFirebase ጋር ሲገናኝ የኔትወርክ ችግር ተከስቷል።',
  };

  if (exactMap[trimmed]) return exactMap[trimmed];

  // Match moveLog patterns
  let m = trimmed.match(/^(?:(\d+)-player match started|Match started) · Pool ([\d,]+) ETB \(Winner takes ([\d,.]+) ETB\)$/);
  if (m) {
    const pPrefix = m[1] ? `የ${m[1]}-ተጫዋቾች ` : '';
    return `${pPrefix}ጨዋታ ተጀምሯል · ጠቅላላ ${m[2]} ETB (አሸናፊ ${m[3]} ETB)`;
  }

  m = trimmed.match(/^Free (\d+)-player practice match started vs Addis Club Bots \(0 ETB\)$/);
  if (m) return `ነጻ የ${m[1]}-ተጫዋቾች ከAddis Club Bots ጋር ጨዋታ ተጀምሯል (0 ETB)`;

  m = trimmed.match(/^(.+) forfeited and left the table$/);
  if (m) return `${m[1]} ጨዋታውን ለቆ ከጠረጴዛው ወጥቷል`;

  m = trimmed.match(/^(.+) left the match$/);
  if (m) return `${m[1]} ከጨዋታው ወጥቷል`;

  m = trimmed.match(/^(.+) forfeited — (.+) wins the table!$/);
  if (m) return `${m[1]} ጨዋታውን ለቋል — ${m[2]} ጠረጴዛውን አሸነፈ!`;

  m = trimmed.match(/^(.+) timed out and was eliminated$/);
  if (m) return `${m[1]} በ30 ሰከንድ ባለመመለሱ ከጠረጴዛው ወጥቷል`;

  m = trimmed.match(/^(.+) timed out and left the table$/);
  if (m) return `${m[1]} ጊዜው አልቆ ከጠረጴዛው ወጥቷል`;

  m = trimmed.match(/^Rolled (\d+) · No valid moves — passing turn$/);
  if (m) return `${m[1]} ወጥቷል · የሚንቀሳቀስ ጠጠር የለም — ተራው ያልፋል`;

  m = trimmed.match(/^Rolled (\d+)$/);
  if (m) return `ዳይስ ${m[1]} ወጣ`;

  m = trimmed.match(/^Deployed Token #(\d+) onto start square( · Captured opponent token!)?$/);
  if (m) {
    return `ጠጠር #${m[1]} መነሻ ካሬ ላይ ወጣ${m[2] ? ' · የተቃዋሚ ጠጠር ተበላ!' : ''}`;
  }

  m = trimmed.match(/^Token #(\d+) reached Home!( · Captured opponent token!)?$/);
  if (m) {
    return `ጠጠር #${m[1]} ቤት ገባ!${m[2] ? ' · የተቃዋሚ ጠጠር ተበላ!' : ''}`;
  }

  m = trimmed.match(/^Moved Token #(\d+) \(\+(\d+)\)( · Captured opponent token!)?$/);
  if (m) {
    return `ጠጠር #${m[1]} (+${m[2]}) ተንቀሳቀሰ${m[3] ? ' · የተቃዋሚ ጠጠር ተበላ!' : ''}`;
  }

  // Ledger & notice patterns
  m = trimmed.match(/^Escrowed stake for ([\d,.]+) ETB match vs (.+)$/);
  if (m) return `ከ${m[2]} ጋር ለ${m[1]} ETB ጨዋታ የተያዘ መደብ`;

  m = trimmed.match(/^Won ([\d,.]+) ETB match vs (.+) \((\d+(?:\.\d+)?)% fee: ([\d,.]+) ETB\)$/);
  if (m) return `ከ${m[2]} ጋር የ${m[1]} ETB ጨዋታ ድል (${m[3]}% ክፍያ፡ ${m[4]} ETB)`;

  m = trimmed.match(/^Deposit queued for review \((.+)\)$/);
  if (m) return `ማስገቢያ ለማረጋገጫ ተልኳል (${m[1]})`;

  m = trimmed.match(/^Verified deposit \((.+)\) · 2h cooldown started$/);
  if (m) return `ማስገቢያው ጸድቋል (${m[1]}) · የ2 ሰዓት ገደብ ተጀምሯል`;

  m = trimmed.match(/^Deposit rejected \(([^)]+)\)(?::\s*(.+))?$/);
  if (m) return `ማስገቢያው ውድቅ ተደርጓል (${m[1]})${m[2] ? `፡ ${m[2]}` : ''}`;

  m = trimmed.match(/^Withdrawal held in escrow for (.+) \((.+)\) · 24h auto-refund protection$/);
  if (m) return `ለ${m[1]} (${m[2]}) የተያዘ ወጪ · የ24 ሰዓት መመለሻ ዋስትና`;

  m = trimmed.match(/^Withdrawal sent \(([\d,]+) ETB via (.+)\)$/);
  if (m) return `ወጪ ተልኳል (${m[1]} ETB በ${m[2]})`;

  m = trimmed.match(/^Withdrawal rejected & refunded \(([\d,]+) ETB\)$/);
  if (m) return `ወጪው ውድቅ ተደርጎ ተመልሷል (${m[1]} ETB)`;

  m = trimmed.match(/^Withdrawal auto-refunded \(([\d,]+) ETB · 24h timeout\)$/);
  if (m) return `ወጪው በ24 ሰዓት ገደብ በራስ-ሰር ተመልሷል (${m[1]} ETB)`;

  m = trimmed.match(/^Deposit of ([\d,]+) ETB verified and credited to your Available Balance\.$/);
  if (m) return `የ${m[1]} ETB ማስገቢያዎ ተረጋግጦ ቀሪ ሂሳብዎ ላይ ተጨምሯል።`;

  m = trimmed.match(/^Deposit of ([\d,]+) ETB auto-approved via (.+) SMS \((.+)\)\.$/);
  if (m) return `የ${m[1]} ETB ማስገቢያዎ በ${m[2]} SMS (${m[3]}) በራስ-ሰር ጸድቋል።`;

  m = trimmed.match(/^Withdrawal of ([\d,]+) ETB marked as sent\.$/);
  if (m) return `የ${m[1]} ETB ወጪዎ ተልኳል።`;

  m = trimmed.match(/^Withdrawal of ([\d,]+) ETB was rejected and refunded to your Available Balance\.$/);
  if (m) return `የ${m[1]} ETB ወጪዎ ውድቅ ተደርጎ ወደ ቀሪ ሂሳብዎ ተመልሷል።`;

  m = trimmed.match(/^Admin balance adjustment \((.+)\)$/);
  if (m) return `የአስተዳዳሪ ቀሪ ሂሳብ ማስተካከያ (${m[1]})`;

  m = trimmed.match(/^Minimum deposit is (\d+) ETB\.$/);
  if (m) return `ዝቅተኛ ማስገቢያ ${m[1]} ETB ነው።`;

  m = trimmed.match(/^Maximum deposit is ([\d,]+) ETB\.$/);
  if (m) return `ከፍተኛ ማስገቢያ ${m[1]} ETB ነው።`;

  m = trimmed.match(/^Minimum withdrawal is (\d+) ETB\.$/);
  if (m) return `ዝቅተኛ ማውጫ መጠን ${m[1]} ETB ነው።`;

  m = trimmed.match(/^Auto-verified deposit via (.+) SMS \((.+)\) · 2h cooldown started$/);
  if (m) return `ማስገቢያው በ${m[1]} SMS (${m[2]}) በራስ-ሰር ጸድቋል · የ2 ሰዓት ገደብ ተጀምሯል`;

  m = trimmed.match(/^Auto-approved via (.+) SMS \((.+)\)$/);
  if (m) return `በ${m[1]} SMS (${m[2]}) በራስ-ሰር ጸድቋል`;

  m = trimmed.match(/^SMS reports ([\d,.]+) ETB, but deposit requested ([\d,.]+) ETB\.$/);
  if (m) return `SMS የ${m[1]} ETB ያሳያል፤ ነገር ግን የተጠየቀው ${m[2]} ETB ነው።`;

  m = trimmed.match(/^SMS channel \((.+)\) does not match selected method \((.+)\)\.$/);
  if (m) return `የSMS መንገድ (${m[1]}) ከተመረጠው (${m[2]}) ጋር አይመሳሰልም።`;

  m = trimmed.match(/^Your ([\d,]+) ETB withdrawal request expired after 24 hours without processing and was automatically returned to your Available Balance\.$/);
  if (m) return `የ${m[1]} ETB የማውጣት ጥያቄዎ 24 ሰዓት ስላለፈው በራስ-ሰር ወደ ቀሪ ሂሳብዎ ተመልሷል።`;

  if (trimmed === 'Transaction reference has already been credited.') {
    return 'ይህ የትራንዛክሽን መለያ ቁጥር ቀደም ብሎ ተረጋግጦ ገብቷል።';
  }

  if (trimmed === 'Transaction ID not found in received bank SMS records.') {
    return 'ይህ የትራንዛክሽን መለያ ቁጥር በደረሱ የባንክ SMS መዝገቦች ውስጥ አልተገኘም።';
  }

  return text;
}
