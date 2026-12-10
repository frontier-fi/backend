export const secondsPerDay = 86400;
export const secondsPerYear = secondsPerDay * 365;
export const twentyFourHoursInMs = secondsPerDay * 1000;

/**
 * Time helper to round timestamp to the nearest hour
 */
export const roundToHour = (timestamp: number) => Math.floor(timestamp / 3600) * 3600;

/**
 * Time helper to round timestamp down to the midnight
 */
export const roundToMidnight = (timestamp: number = now()) => Math.floor(timestamp / 86400) * 86400;

/**
 * Returns the timestamp for the days ago
 *
 * @param daysAgo
 * @returns
 */
export const daysAgo = (daysAgo: number): number => {
    return Math.floor(+new Date(Date.now() - daysAgo * secondsPerDay * 1000) / 1000);
};

/**
 * Returns the timestamp for the hours ago
 *
 * @param hoursAgo
 * @returns
 */
export const hoursAgo = (hoursAgo: number): number => {
    return Math.floor(+new Date(Date.now() - hoursAgo * 3600 * 1000) / 1000);
};

export const now = (): number => Math.floor(Date.now() / 1000);
