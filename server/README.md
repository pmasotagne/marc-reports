# MARC Reports - PHP SFTP Backend

This backend receives report files from the CloudApp over HTTPS and forwards them to an SFTP server. Each institution hosts its own copy of [`sftp-backend.php`](sftp-backend.php).

## Installation

1. Deploy the script to a PHP-enabled web server with HTTPS.
2. Install phpseclib 3 in the same directory:

   ```bash
   composer require phpseclib/phpseclib:^3.0
   ```

   Keep the generated `vendor` directory alongside the script. The backend also supports `ext-ssh2` for password authentication; private keys supplied as text require phpseclib.

3. Ensure the server can resolve the SFTP hostname and connect to its configured TCP port. If the SFTP server restricts source IPs, allow the backend server's public outbound IP.
4. In the CloudApp's administrator-only SFTP settings, enter the HTTPS address of the script as **SFTP backend URL**, then configure the destination and credentials.

## Endpoints

Paths below are relative to the directory containing the script.

| Method | Endpoint | Purpose |
| --- | --- | --- |
| GET | `sftp-backend.php?route=health` | Check the backend and available SFTP driver. |
| POST | `sftp-backend.php?route=test` | Test authentication and directory listing. |
| POST | `sftp-backend.php?route=list` | List remote files. |
| POST | `sftp-backend.php?route=upload` | Upload one file. |
| POST | `sftp-backend.php?route=upload-batch` | Upload multiple files using one connection. |

POST requests use JSON. The CloudApp supplies the SFTP connection details and file contents; credentials are not configured in the PHP script. An administrator saves the shared connection in Alma; all CloudApp users can then send files. The connection credentials are available in users’ browsers, while the SFTP settings interface remains administrator-only.

## Access and troubleshooting

HTTPS requests come from the user's browser; SFTP connections come from the PHP server. Browser access therefore requires the users' public outbound IPs if the web server uses an IP allowlist.

The optional `ALLOWED_ORIGINS` environment variable accepts comma-separated browser origins; its default is `*`. CORS does not authenticate callers, and this script does not validate Alma roles.

A healthy response confirms the PHP endpoint is running, not SFTP connectivity. DNS errors or connection timeouts require checking the backend server's DNS and network access. A successful connection test does not verify upload permissions.
