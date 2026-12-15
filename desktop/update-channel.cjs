'use strict';

// The channel is a user preference. A release retains its own identity.
function acceptsRelease(channel, prerelease) {
  return channel === 'preview' || (channel === 'stable' && prerelease === false);
}

module.exports = { acceptsRelease };
