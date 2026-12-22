/**
 * Whether people can add Safes and use their money. Off unless VITE_SAFES is "true". While it is off nothing that was
 * saved is deleted, and a run that was made from a Safe can still be finished, from History.
 */
export const SAFES_ENABLED: boolean = import.meta.env.VITE_SAFES === "true";
