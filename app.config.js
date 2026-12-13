const appJson = require('./app.json');

module.exports = ({ config }) => {
  const baseConfig = appJson.expo || config || {};
  const isNetlify = process.env.NETLIFY === 'true' || process.env.EXPO_PUBLIC_BASE_URL === '';

  return {
    ...baseConfig,
    experiments: {
      ...(baseConfig.experiments || {}),
      baseUrl: isNetlify ? '' : (baseConfig.experiments?.baseUrl ?? '/NEXORA-AI'),
    },
  };
};
