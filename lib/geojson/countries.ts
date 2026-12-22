/**
 * ISO 3166-1 alpha-2 country codes, for the EUIS "ProducerCountry" property
 * ("GeoJSON File Description": the country of production ISO2 code; common
 * error 12: invalid producer country ISO2 code).
 *
 * The 249 officially assigned codes, plus XK (Kosovo), a user-assigned code
 * the European Commission uses for Kosovo.
 */
const ASSIGNED =
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ " +
  "BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
  "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ " +
  "DE DJ DK DM DO DZ " +
  "EC EE EG EH ER ES ET " +
  "FI FJ FK FM FO FR " +
  "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY " +
  "HK HM HN HR HT HU " +
  "ID IE IL IM IN IO IQ IR IS IT " +
  "JE JM JO JP " +
  "KE KG KH KI KM KN KP KR KW KY KZ " +
  "LA LB LC LI LK LR LS LT LU LV LY " +
  "MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ " +
  "NA NC NE NF NG NI NL NO NP NR NU NZ " +
  "OM " +
  "PA PE PF PG PH PK PL PM PN PR PS PT PW PY " +
  "QA " +
  "RE RO RS RU RW " +
  "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ " +
  "TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ " +
  "UA UG UM US UY UZ " +
  "VA VC VE VG VI VN VU " +
  "WF WS " +
  "YE YT " +
  "ZA ZM ZW";

export const COUNTRY_CODES: ReadonlySet<string> = new Set([...ASSIGNED.split(" "), "XK"]);

/**
 * Codes people often write instead of the ISO one: EU-style codes for the
 * United Kingdom and Greece, and ISO alpha-3 codes of countries that produce
 * EUDR commodities. Used only to suggest the right code, never applied.
 */
const SUGGEST: Record<string, string> = {
  UK: "GB",
  EL: "GR",
  IDN: "ID",
  MYS: "MY",
  THA: "TH",
  VNM: "VN",
  PHL: "PH",
  PNG: "PG",
  LAO: "LA",
  KHM: "KH",
  MMR: "MM",
  IND: "IN",
  LKA: "LK",
  CHN: "CN",
  BRA: "BR",
  ARG: "AR",
  PRY: "PY",
  BOL: "BO",
  URY: "UY",
  COL: "CO",
  PER: "PE",
  ECU: "EC",
  VEN: "VE",
  MEX: "MX",
  GTM: "GT",
  HND: "HN",
  NIC: "NI",
  CRI: "CR",
  SLV: "SV",
  PAN: "PA",
  USA: "US",
  CAN: "CA",
  CIV: "CI",
  GHA: "GH",
  CMR: "CM",
  NGA: "NG",
  LBR: "LR",
  SLE: "SL",
  GIN: "GN",
  TGO: "TG",
  BEN: "BJ",
  COD: "CD",
  COG: "CG",
  GAB: "GA",
  AGO: "AO",
  UGA: "UG",
  KEN: "KE",
  TZA: "TZ",
  ETH: "ET",
  RWA: "RW",
  BDI: "BI",
  MDG: "MG",
  AUS: "AU",
  NZL: "NZ",
  RUS: "RU",
  UKR: "UA",
  TUR: "TR",
};

/** The ISO code someone probably meant, or null. */
export function suggestCountry(code: string): string | null {
  return SUGGEST[code.trim().toUpperCase()] ?? null;
}
