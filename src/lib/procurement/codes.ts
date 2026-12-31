// Plain names for the codes TED puts into a notice ("neg-w-call", "cn-standard").
// The names are those of the code lists of the Publications Office of the European Union, read on 31 December 2026:
// https://docs.ted.europa.eu/eforms/latest/reference/code-lists/procurement-procedure-type.html
// https://docs.ted.europa.eu/eforms/latest/reference/code-lists/notice-type.html
const PROCEDURE: Record<string, string> = {
  open: "Open",
  restricted: "Restricted",
  "neg-w-call": "Negotiated with prior publication of a call for competition / competitive with negotiation",
  "neg-wo-call": "Negotiated without prior call for competition",
  "comp-dial": "Competitive dialogue",
  "comp-tend": "Competitive tendering (article 5(3) of Regulation 1370/2007)",
  "exp-int-rail": "Request for expression of interest – only for rail (article 5(3b) of Regulation 1370/2007)",
  innovation: "Innovation partnership",
  "oth-mult": "Other multiple stage procedure",
  "oth-single": "Other single stage procedure",
};
const NOTICE_TYPE: Record<string, string> = {
  "cn-standard": "Contract or concession notice – standard regime",
  "cn-social": "Contract notice – light regime",
  "cn-desg": "Design contest notice",
  "pin-cfc-standard": "Prior information notice or a periodic indicative notice used as a call for competition – standard regime",
  "pin-cfc-social": "Prior information notice or a periodic indicative notice used as a call for competition – light regime",
  "qu-sy": "Notice on the existence of a qualification system",
  subco: "Subcontracting notice",
};

/** The publisher's own word, or for a TED code its official name. An unknown code is shown as it is, never guessed. */
export function plainCode(source: string, field: "procedure" | "noticeType", code: string | null): string | null {
  if (!code || source !== "ted") return code;
  return (field === "procedure" ? PROCEDURE : NOTICE_TYPE)[code] ?? code;
}
