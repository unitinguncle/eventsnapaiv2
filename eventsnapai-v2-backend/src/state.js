// src/state.js
// Shared application runtime state.
// Singleton in Node's require cache — any module that requires it
// reads and writes the same object instance.
//
// isShuttingDown:    set to true by SIGTERM handler in server.js.
//                    upload.js checks this before accepting new uploads
//                    and returns 503 instead of accepting long-running requests
//                    that will be hard-killed mid-way.
//
// isMaintenanceMode: toggled by admin API (via global_settings table).
//                    app.js gates all non-auth routes when true.

module.exports = {
    isShuttingDown: false,
    isMaintenanceMode: false,
};
