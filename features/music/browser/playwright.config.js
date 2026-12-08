export default {
    testDir: './specs',
    timeout: 180_000,
    fullyParallel: false,
    workers: 1, // tests share one server; state must not interleave
    retries: 0,
    reporter: [['list']],
    use: {
        baseURL: process.env.JF_BASE || 'http://localhost:8096',
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
        video: 'off'
    },
    projects: [
        {
            name: 'chromium',
            use: {
                browserName: 'chromium',
                launchOptions: {
                    args: ['--autoplay-policy=no-user-gesture-required']
                }
            }
        }
    ]
};
