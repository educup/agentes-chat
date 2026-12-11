const { withInfoPlist } = require("expo/config-plugins");
const { ios: spanishPermissions } = require("../assets/locales/es.json");

module.exports = (config) =>
  withInfoPlist(config, (cfg) => {
    cfg.modResults.CFBundleDevelopmentRegion = "es";
    for (const [key, value] of Object.entries(spanishPermissions)) {
      if (Object.hasOwn(cfg.modResults, key)) cfg.modResults[key] = value;
    }
    return cfg;
  });
