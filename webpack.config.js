const path = require('path');
const { VueLoaderPlugin } = require('vue-loader');
const webpack = require('webpack');
const { BundleAnalyzerPlugin } = require('webpack-bundle-analyzer');

module.exports = (env, argv) => {

  const isProduction = argv.mode === 'production';

  const shouldAnalyze = process.env.ANALYZE === 'true';

const extensionConfig = {
  entry: {
    extension: path.resolve(__dirname, 'src', 'extension.ts'),
  },
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: '[name].js',
    libraryTarget: 'commonjs2',
    devtoolModuleFilenameTemplate: '../[resource-path]',
    clean: {
      keep: /views\//,
    },
  },
  devtool: isProduction ? false : 'source-map',
  target: 'node',

  node: {
    __dirname: false,
    __filename: false,
  },

  externals: [
    { vscode: 'commonjs vscode' },
    function ({ request }, callback) {
      if (typeof request === 'string' && request.startsWith('node:')) {
        return callback(null, 'commonjs ' + request.slice('node:'.length));
      }
      callback();
    },
  ],
  optimization: {
    minimize: isProduction,
  },
  module: {
    rules: [
      {
        test: /\.ts$/,

        exclude: [/node_modules/, /src[\\/]test/],
        use: [
          {
            loader: 'ts-loader',
            options: {
              compilerOptions: {
                module: 'es6',
              },

              onlyCompileBundledFiles: true,
            },
          },
        ],
      },
    ],
  },
  resolve: {

    extensions: ['.ts', '.js'],
  },
  infrastructureLogging: {
    level: 'log',
  },
};

const webViewConfig = {
  entry: {
    webview: path.resolve(__dirname, 'src', 'views', 'webview', 'main.ts'),
  },
  output: {
    path: path.resolve(__dirname, 'dist', 'views'),
    filename: '[name]-bundle.js',
  },

  target: 'web',
  devtool: isProduction ? false : 'source-map',
  optimization: {
    minimize: isProduction,
  },
  performance: {

    hints: isProduction ? 'error' : false,
    maxEntrypointSize: 1024 * 1024, // 1MB
    maxAssetSize: 1024 * 1024, // 1MB
  },
  module: {
    rules: [
      {
        test: /\.scss$/,
        use: [
          {
            loader: 'vue-style-loader',
          },
          {
            loader: 'css-loader',
          },
          {
            loader: 'sass-loader',
            options: {
              sourceMap: true,
              api: 'legacy',
              sassOptions: {
                silenceDeprecations: ['legacy-js-api', 'import'],
                includePaths: [path.resolve(__dirname, 'node_modules')],
                quietDeps: true,
              },
            },
          },
        ],
      },
      {
        test: /\.vue$/,
        use: 'vue-loader',

        exclude: [/node_modules/, /src[\\/]test/],
      },
      {
        test: /\.css$/,
        use: ['vue-style-loader', 'css-loader'],
      },
      {
        test: /\.tsx?$/,
        use: {
          loader: 'ts-loader',
          options: {
            appendTsSuffixTo: [/\.vue$/],

            onlyCompileBundledFiles: true,

            compilerOptions: {
              module: 'es2020',

              noUnusedLocals: false,
              noUnusedParameters: false,
            },
          },
        },

        exclude: [/node_modules/, /src[\\/]test/],
      },
    ],
  },
  resolve: {
    conditionNames: ['import'],
    extensions: ['.ts', '.js', '.vue', '.json'],
    fallback: {
      os: require.resolve('os-browserify/browser'),
      path: require.resolve('path-browserify'),
      stream: require.resolve('stream-browserify'),
      assert: require.resolve('assert/'),
    },
  },
  plugins: [
    new VueLoaderPlugin(),
    new webpack.DefinePlugin({
      __VUE_OPTIONS_API__: false,
      __VUE_PROD_DEVTOOLS__: false,
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: false,
    }),
    ...(shouldAnalyze ? [new BundleAnalyzerPlugin({
      analyzerMode: 'static',
      reportFilename: 'bundle-report.html',
      openAnalyzer: false,
      generateStatsFile: true,
      statsFilename: 'bundle-stats.json',
    })] : []),
  ],
};

return [extensionConfig, webViewConfig];
};