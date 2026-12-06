'use strict';

// A separate opt-in job; never adopts or stops the coding collector.
const darwin = require('./coding-activity-service').createCountService('token');
const selected = dependencies => (dependencies?.platform || process.platform) === 'linux' ? require('./token-history-linux-service') : darwin;
module.exports = { ...darwin,
  installService: dependencies => selected(dependencies).installService(dependencies),
  serviceStatus: dependencies => selected(dependencies).serviceStatus(dependencies),
  uninstallService: dependencies => selected(dependencies).uninstallService(dependencies),
  runServiceCli: (args, dependencies) => selected(dependencies).runServiceCli(args, dependencies),
};
