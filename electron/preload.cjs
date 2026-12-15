'use strict';

const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld(
  'fieldnotesDesktop',
  Object.freeze({
    isDesktop: true,
    platform: process.platform,
  }),
);
