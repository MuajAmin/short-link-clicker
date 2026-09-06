module.exports = {
  apps: [
    {
      name: 'autoclicker',
      script: 'worker.js',
      max_memory_restart: '1500M',
      restart_delay: 10000,
      autorestart: true,
      max_restarts: 9999,
      watch: false,
      log_file: './logs/combined.log',
      error_file: './logs/error.log',
      out_file: './logs/out.log',
      merge_logs: true,
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      env: {
        NODE_ENV: 'production',
        DISPLAY: ':99'
      }
    }
  ]
};
