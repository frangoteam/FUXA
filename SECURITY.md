# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in FUXA, please report it privately by email:

dev@frangoteam.org

Please **do not open a public GitHub issue for security vulnerabilities**.

We will acknowledge receipt of your report as soon as possible and investigate the issue.

Responsible disclosure helps us fix vulnerabilities before they are publicly disclosed.

---

## Scope

FUXA is an industrial SCADA/HMI platform intended to run in **trusted environments** managed by system administrators.

Certain features such as server-side scripting, automation logic, or device integrations are **intentional capabilities** of the platform and not considered vulnerabilities when used as designed.

Security reports should focus on **unintended access, privilege escalation, authentication bypass, or data exposure**.

## Out of Scope

The following configurations are considered insecure by design and are out of scope for vulnerability reports:

- Deployments with `secureEnabled=false`
- Deployments where authentication and authorization are intentionally disabled
- Scenarios requiring the administrator to explicitly disable security features
- Reports demonstrating access to functionality that is intentionally exposed when security is disabled

When `secureEnabled=false`, FUXA operates in an unsecured mode intended only for trusted environments. Behavior resulting from the absence of authentication or authorization in this mode is not considered a security vulnerability.

## Intended Behavior

With `secureEnabled=true`, requests without a valid token are handled as the **guest** user, so that projects can offer public or shared HMI panels. What a guest can do is decided by the permissions configured in the project. Permissions are optional: **an element without a permission is not restricted**.

The following behaviors are intentional and are not considered vulnerabilities:

- **Alarms without a permission**: guests can see and acknowledge them. To restrict an alarm, set its permission, both *Show* and *Enabled*.
- **Scripts without a permission**: everyone can run them, including guests. To restrict a script, set its permission.
- **Frontend Script Access**: all system functions are disabled by default. Enabling one (for example `$setTag` or `$enableDevice`) makes it available to the frontend of the project, which can include guests.
- **Tag values without a read permission**: guests can read live and historical values.
- **Tag writes and device enabling without a write permission**: every signed-in user can perform them through the HMI connection (Socket.IO). Guests are refused, unless `secureOnlyEditor` is enabled.
- **Permissions on HMI elements** (controls, menu items): they define what the interface shows and enables. They do not protect the tag or the view behind it. To protect the data, set the read/write permission on the tag or device (available from version 1.3.7).

A way to **bypass a permission that is configured** is not intended: please report it.

---

## Supported Versions

The **latest stable release** of FUXA is the only version that receives security updates.

Before reporting a vulnerability, please verify that the issue still exists in the latest version.

---

## Security Updates

Security fixes are released as part of normal version releases.

When appropriate, security-related fixes will be documented in the release notes.

---

Thank you for helping improve the security of FUXA.
