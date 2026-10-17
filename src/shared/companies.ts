/** Fictional company directory used by the mock enrichment provider (deterministic demos). */
export interface CompanyProfile {
  domain: string;
  companyName: string;
  industry: string;
  sizeBand: string;
  country: string;
  websiteTitle: string;
}

export const MOCK_COMPANIES: CompanyProfile[] = [
  {domain: "northwindsoftware.io", companyName: "Northwind Software", industry: "SaaS", sizeBand: "201-1000", country: "US", websiteTitle: "Northwind — Workflow automation for ops teams"},
  {domain: "acmeanalytics.com", companyName: "Acme Analytics", industry: "SaaS", sizeBand: "51-200", country: "US", websiteTitle: "Acme Analytics | Product analytics"},
  {domain: "brightledger.com", companyName: "BrightLedger", industry: "Fintech", sizeBand: "51-200", country: "GB", websiteTitle: "BrightLedger — Modern accounting"},
  {domain: "helixhealth.de", companyName: "Helix Health", industry: "Healthcare", sizeBand: "1000+", country: "DE", websiteTitle: "Helix Health GmbH"},
  {domain: "cartwheel.shop", companyName: "Cartwheel", industry: "E-commerce", sizeBand: "11-50", country: "US", websiteTitle: "Cartwheel — Shop independent brands"},
  {domain: "freightloop.com", companyName: "FreightLoop", industry: "Logistics", sizeBand: "201-1000", country: "NL", websiteTitle: "FreightLoop | Digital freight forwarding"},
  {domain: "lumenlearn.com", companyName: "LumenLearn", industry: "Education", sizeBand: "51-200", country: "US", websiteTitle: "LumenLearn — Online courses for teams"},
  {domain: "vaultguard.io", companyName: "VaultGuard", industry: "Cybersecurity", sizeBand: "201-1000", country: "US", websiteTitle: "VaultGuard — Zero trust access"},
  {domain: "pixelforge.studio", companyName: "PixelForge Studio", industry: "Media", sizeBand: "11-50", country: "GB", websiteTitle: "PixelForge — Creative studio"},
  {domain: "stonebridge-re.com", companyName: "Stonebridge Realty", industry: "Real Estate", sizeBand: "51-200", country: "US", websiteTitle: "Stonebridge Realty"},
  {domain: "quantumpay.fr", companyName: "QuantumPay", industry: "Fintech", sizeBand: "201-1000", country: "FR", websiteTitle: "QuantumPay — Paiements B2B"},
  {domain: "medisync.de", companyName: "MediSync", industry: "Healthcare", sizeBand: "51-200", country: "DE", websiteTitle: "MediSync — Klinik-Software"},
  {domain: "cloudnest.io", companyName: "CloudNest", industry: "SaaS", sizeBand: "1000+", country: "US", websiteTitle: "CloudNest — Cloud cost management"},
  {domain: "greenfield-mfg.com", companyName: "Greenfield Manufacturing", industry: "Manufacturing", sizeBand: "1000+", country: "US", websiteTitle: "Greenfield Manufacturing Co."},
  {domain: "tradewind.es", companyName: "Tradewind Logística", industry: "Logistics", sizeBand: "201-1000", country: "ES", websiteTitle: "Tradewind Logística"},
  {domain: "nordicpay.se", companyName: "NordicPay", industry: "Fintech", sizeBand: "51-200", country: "SE", websiteTitle: "NordicPay — Payments for the Nordics"},
  {domain: "mapleops.ca", companyName: "MapleOps", industry: "SaaS", sizeBand: "11-50", country: "CA", websiteTitle: "MapleOps — Incident management"},
  {domain: "sunrise-health.com.au", companyName: "Sunrise Health", industry: "Healthcare", sizeBand: "201-1000", country: "AU", websiteTitle: "Sunrise Health Group"},
  {domain: "bytecraft.in", companyName: "ByteCraft", industry: "SaaS", sizeBand: "201-1000", country: "IN", websiteTitle: "ByteCraft — Dev tooling"},
  {domain: "orbitmedia.com", companyName: "Orbit Media", industry: "Media", sizeBand: "51-200", country: "US", websiteTitle: "Orbit Media Network"},
  {domain: "ironclad-security.com", companyName: "Ironclad Security", industry: "Cybersecurity", sizeBand: "51-200", country: "GB", websiteTitle: "Ironclad Security Ltd"},
  {domain: "tidewater-logistics.com", companyName: "Tidewater Logistics", industry: "Logistics", sizeBand: "1000+", country: "US", websiteTitle: "Tidewater Logistics"},
  {domain: "learnloop.de", companyName: "LearnLoop", industry: "Education", sizeBand: "11-50", country: "DE", websiteTitle: "LearnLoop — Lernplattform"},
  {domain: "finch-capital.co.uk", companyName: "Finch Capital", industry: "Fintech", sizeBand: "11-50", country: "GB", websiteTitle: "Finch Capital"},
  {domain: "datapulse.io", companyName: "DataPulse", industry: "SaaS", sizeBand: "51-200", country: "NL", websiteTitle: "DataPulse — Real-time BI"},
  {domain: "homestead-realty.com", companyName: "Homestead Realty", industry: "Real Estate", sizeBand: "11-50", country: "US", websiteTitle: "Homestead Realty"},
  {domain: "carebridge.fr", companyName: "CareBridge", industry: "Healthcare", sizeBand: "201-1000", country: "FR", websiteTitle: "CareBridge Santé"},
  {domain: "shopsphere.com", companyName: "ShopSphere", industry: "E-commerce", sizeBand: "201-1000", country: "US", websiteTitle: "ShopSphere — Commerce platform"},
  {domain: "forgeworks.de", companyName: "ForgeWorks", industry: "Manufacturing", sizeBand: "201-1000", country: "DE", websiteTitle: "ForgeWorks AG"},
  {domain: "sentinelcloud.io", companyName: "SentinelCloud", industry: "Cybersecurity", sizeBand: "1000+", country: "US", websiteTitle: "SentinelCloud — Threat detection"},
  {domain: "atlasfreight.ca", companyName: "Atlas Freight", industry: "Logistics", sizeBand: "51-200", country: "CA", websiteTitle: "Atlas Freight Inc."},
  {domain: "ledgerly.com", companyName: "Ledgerly", industry: "Fintech", sizeBand: "201-1000", country: "US", websiteTitle: "Ledgerly — Spend management"},
  {domain: "brightpath.edu", companyName: "BrightPath Academy", industry: "Education", sizeBand: "201-1000", country: "US", websiteTitle: "BrightPath Academy"},
  {domain: "signalhq.com", companyName: "SignalHQ", industry: "SaaS", sizeBand: "11-50", country: "GB", websiteTitle: "SignalHQ — Customer feedback"},
  {domain: "verdant-foods.com", companyName: "Verdant Foods", industry: "Manufacturing", sizeBand: "1000+", country: "FR", websiteTitle: "Verdant Foods"},
  {domain: "pulsehealth.io", companyName: "PulseHealth", industry: "Healthcare", sizeBand: "11-50", country: "US", websiteTitle: "PulseHealth — Remote monitoring"},
  {domain: "kitecommerce.de", companyName: "KiteCommerce", industry: "E-commerce", sizeBand: "51-200", country: "DE", websiteTitle: "KiteCommerce"},
  {domain: "nimbusmetrics.com", companyName: "Nimbus Metrics", industry: "SaaS", sizeBand: "201-1000", country: "US", websiteTitle: "Nimbus Metrics"},
  {domain: "harborview-re.com", companyName: "Harborview Real Estate", industry: "Real Estate", sizeBand: "201-1000", country: "AU", websiteTitle: "Harborview Real Estate"},
  {domain: "granitebank.com", companyName: "Granite Bank", industry: "Fintech", sizeBand: "1000+", country: "US", websiteTitle: "Granite Bank"},
  {domain: "streamwave.tv", companyName: "StreamWave", industry: "Media", sizeBand: "201-1000", country: "US", websiteTitle: "StreamWave"},
  {domain: "polarsec.se", companyName: "PolarSec", industry: "Cybersecurity", sizeBand: "11-50", country: "SE", websiteTitle: "PolarSec AB"},
  {domain: "quickcrate.com", companyName: "QuickCrate", industry: "E-commerce", sizeBand: "11-50", country: "CA", websiteTitle: "QuickCrate"},
  {domain: "mindgrove.in", companyName: "MindGrove", industry: "Education", sizeBand: "51-200", country: "IN", websiteTitle: "MindGrove Learning"},
  {domain: "alpinesoft.ch", companyName: "AlpineSoft", industry: "SaaS", sizeBand: "51-200", country: "CH", websiteTitle: "AlpineSoft AG"},
  {domain: "bluebird-logistics.nl", companyName: "Bluebird Logistics", industry: "Logistics", sizeBand: "51-200", country: "NL", websiteTitle: "Bluebird Logistics B.V."},
  {domain: "novacare.es", companyName: "NovaCare", industry: "Healthcare", sizeBand: "51-200", country: "ES", websiteTitle: "NovaCare Salud"},
  {domain: "craftline.co.uk", companyName: "Craftline", industry: "Manufacturing", sizeBand: "11-50", country: "GB", websiteTitle: "Craftline Ltd"},
  {domain: "zenithhr.com", companyName: "ZenithHR", industry: "SaaS", sizeBand: "51-200", country: "US", websiteTitle: "ZenithHR — People platform"},
  {domain: "evergreen-insure.com", companyName: "Evergreen Insurance", industry: "Fintech", sizeBand: "201-1000", country: "US", websiteTitle: "Evergreen Insurance"},
];

export const INDUSTRIES = [...new Set(MOCK_COMPANIES.map((c) => c.industry))].sort();
export const COUNTRIES = [...new Set(MOCK_COMPANIES.map((c) => c.country))].sort();
