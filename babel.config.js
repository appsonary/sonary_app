module.exports = function (api) {
  api.cache(true);
  return {
    presets: ['babel-preset-expo'],
    plugins: [
      // react-native-reanimated/plugin deve ser o último plugin declarado
      'react-native-reanimated/plugin',
    ],
  };
};
