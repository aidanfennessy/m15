window.M15_CONFIG = {
  stopId: 'MTA_401786',
  stopName: '2 Av / E 3 St',
  line: 'MTA NYCT_M15',
  direction: '1',

  // Some southbound trips end at Pike St, short of South Ferry. Only buses
  // whose headsign contains this text are listed; blank lists them all.
  destination: 'SOUTH FERRY',

  // Leave blank to read the keyless feed that bustime.mta.info itself uses.
  // Set an MTA Bus Time developer key to read the documented SIRI API instead.
  apiKey: ''
};
