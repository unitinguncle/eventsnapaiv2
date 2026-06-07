'use strict';

/**
 * src/middleware/validateUuid.js  (v2)
 * Validates one or more named route parameters are valid UUID v4.
 * Accepts variadic args: validateUuid('eventId', 'photoId')
 */

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validateUuid(...paramNames) {
  return (req, res, next) => {
    for (const name of paramNames) {
      const value = req.params[name];
      if (value && !UUID_REGEX.test(value)) {
        return res.status(400).json({
          error: `Invalid ${name} — must be a valid UUID`,
        });
      }
    }
    next();
  };
}

module.exports = { validateUuid };