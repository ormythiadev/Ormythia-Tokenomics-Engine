// BUILD_ID lets the batch page notice it's an out-of-date tab (it compares against /api/version before sending).
export default { env: { BUILD_ID: process.env.VERCEL_DEPLOYMENT_ID ?? "dev" } };
