// The switch for the daily alert emails, in a file of its own because the pages read it too.
/** true: the first workflow run from ALERTS_FROM_UTC_HOUR on emails every confirmed alert. false: no daily email goes out, and the site says so. */
export const DAILY_ALERTS_ON: boolean = true;

/**
 * The hour (UTC) from which the day's emails may go out. GitHub starts the scheduled run of 00:17 mostly between 05:00
 * and 07:00, and the one after it only in the afternoon: with a start at 06:00 many days waited for that second run.
 */
export const ALERTS_FROM_UTC_HOUR = 4;

/** Said wherever an alert can be set up while the switch is off. */
export const ALERTS_NOT_YET = "Daily emails have not started yet. A confirmed alert will be used when they start.";
