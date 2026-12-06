'use strict';

// A separate opt-in job; never adopts or stops the coding collector.
module.exports = require('./coding-activity-service').createCountService('token');
