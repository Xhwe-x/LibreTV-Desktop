// Keep the official Next.js standalone entry unchanged. An EOF on the host-owned
// pipe means the desktop is gone (including a crash), so do not leave Node behind.
'use strict';
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));
process.stdin.resume();
require('./server.js');
