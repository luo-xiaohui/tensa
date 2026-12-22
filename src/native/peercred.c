#include <node_api.h>
#include "hostsys.h"
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#include <errno.h>
#include <Security/Security.h>
#include <sys/proc_info.h>
#include <libproc.h>
#include <dispatch/dispatch.h>
#include <sys/sysctl.h>
#include <stdlib.h>
#include <string.h>

#ifndef SOL_LOCAL
#define SOL_LOCAL 0
#endif
#ifndef LOCAL_PEERPID
#define LOCAL_PEERPID 2
#endif

static napi_value GetPeerCredentials(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  if (argc < 1) {
    napi_throw_type_error(env, NULL, "Expected socket file descriptor integer");
    return NULL;
  }

  int32_t fd = -1;
  if (napi_get_value_int32(env, args[0], &fd) != napi_ok || fd < 0) {
    napi_throw_type_error(env, NULL, "Invalid file descriptor");
    return NULL;
  }

  pid_t pid = -1;
  socklen_t pid_len = sizeof(pid);
  if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &pid_len) != 0 || pid_len != sizeof(pid) || pid <= 0) {
    napi_throw_error(env, "EPEERPID", "getsockopt(LOCAL_PEERPID) failed");
    return NULL;
  }

  uid_t euid = (uid_t)-1;
  gid_t egid = (gid_t)-1;
  if (getpeereid(fd, &euid, &egid) != 0) {
    napi_throw_error(env, "EPEEREID", "getpeereid() failed");
    return NULL;
  }

  napi_value result;
  napi_create_object(env, &result);

  napi_value v_pid, v_uid, v_gid;
  napi_create_int32(env, (int32_t)pid, &v_pid);
  napi_create_uint32(env, (uint32_t)euid, &v_uid);
  napi_create_uint32(env, (uint32_t)egid, &v_gid);

  napi_set_named_property(env, result, "pid", v_pid);
  napi_set_named_property(env, result, "uid", v_uid);
  napi_set_named_property(env, result, "gid", v_gid);
  return result;
}


static bool number(napi_env env, napi_value object, const char *key, double n) {
  napi_value v;
  return napi_create_double(env, n, &v) == napi_ok && napi_set_named_property(env, object, key, v) == napi_ok;
}

// Validate the running guest, not the file currently occupying its path.
static const char *signed_host(pid_t pid) {
  static const struct { const char *kind; CFStringRef requirement; } hosts[] = {
    { "antigravity", CFSTR("anchor apple generic and certificate leaf[subject.OU] = \"EQHXZ8M8AV\" and (identifier \"language_server\" or identifier \"com.google.antigravity\")") },
    { "claude", CFSTR("anchor apple generic and certificate leaf[subject.OU] = \"Q6L2SF6YDW\" and identifier \"com.anthropic.claude-code\"") },
    { "claude-desktop", CFSTR("anchor apple generic and certificate leaf[subject.OU] = \"Q6L2SF6YDW\" and identifier \"com.anthropic.claudefordesktop\"") },
    { "claude-helper", CFSTR("anchor apple generic and certificate leaf[subject.OU] = \"Q6L2SF6YDW\" and identifier \"disclaimer\"") },
    { "codex", CFSTR("anchor apple generic and certificate leaf[subject.OU] = \"2DC432GLL2\" and identifier \"codex\"") },
    { "agy", CFSTR("anchor apple generic and certificate leaf[subject.OU] = \"EQHXZ8M8AV\" and identifier \"cli\"") }
  };
  enum { host_count = sizeof(hosts) / sizeof(*hosts) };
  static dispatch_once_t once;
  static SecRequirementRef requirements[host_count];
  dispatch_once(&once, ^{
    for (size_t index = 0; index < host_count; index++) {
      SecRequirementRef requirement = NULL;
      if (SecRequirementCreateWithString(hosts[index].requirement, kSecCSDefaultFlags, &requirement) == errSecSuccess)
        requirements[index] = requirement;
    }
  });
  CFNumberRef n = CFNumberCreate(NULL, kCFNumberIntType, &pid);
  if (!n) return "";
  const void *keys[] = { kSecGuestAttributePid }, *values[] = { n };
  CFDictionaryRef attrs = CFDictionaryCreate(NULL, keys, values, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
  CFRelease(n);
  if (!attrs) return "";
  SecCodeRef code = NULL;
  OSStatus status = SecCodeCopyGuestWithAttributes(NULL, attrs, kSecCSDefaultFlags, &code);
  CFRelease(attrs);
  if (status != errSecSuccess) return "";
  const char *kind = "";
  for (size_t index = 0; index < host_count; index++) {
    if (!requirements[index]) continue;
    status = SecCodeCheckValidity(code, kSecCSDefaultFlags, requirements[index]);
    if (status == errSecSuccess) { kind = hosts[index].kind; break; }
  }
  CFRelease(code);
  return kind;
}

static bool read_pid(napi_env env, napi_value arg, pid_t *pid) {
  double value;
  if (napi_get_value_double(env, arg, &value) != napi_ok || !(value >= 1 && value <= INT32_MAX)) return false;
  *pid = (pid_t)value;
  return value == *pid;
}

static bool read_identity(pid_t pid, struct proc_bsdinfo *identity) {
  return proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, identity, sizeof(*identity)) == sizeof(*identity)
      && identity->pbi_pid == (uint32_t)pid;
}

static bool unchanged(pid_t pid, const struct proc_bsdinfo *before) {
  struct proc_bsdinfo after;
  return read_identity(pid, &after)
      && before->pbi_start_tvsec == after.pbi_start_tvsec && before->pbi_start_tvusec == after.pbi_start_tvusec
      && before->pbi_ppid == after.pbi_ppid && before->pbi_uid == after.pbi_uid;
}

static bool set_identity(napi_env env, napi_value result, const struct proc_bsdinfo *identity) {
  return number(env, result, "pid", identity->pbi_pid) && number(env, result, "ppid", identity->pbi_ppid)
      && number(env, result, "uid", identity->pbi_uid)
      && number(env, result, "startUs", identity->pbi_start_tvsec * 1000000.0 + identity->pbi_start_tvusec);
}

static bool is_apple_string(const char *entry) {
  static const char *const keys[] = {
    "pfz=", "MallocNanoZone=", "MallocExperiment=", "HardenedRuntime=", "stack_guard=",
    "malloc_entropy=", "ptr_munge=", "main_stack=", "executable_file=", "dyld_file=",
    "executable_cdhash=", "dyld_flags=", "subsystem_root_path=", "executable_boothash=",
    "ptrauth_disabled=", "arm64e_abi=", "th_port=", "vm_force_4k_pages=", "security_config="
  };
  for (size_t index = 0; index < sizeof(keys) / sizeof(*keys); index++) {
    if (strncmp(entry, keys[index], strlen(keys[index])) == 0) return true;
  }
  return false;
}

static napi_value parse_command(napi_env env, const char *buffer, size_t length, const struct proc_bsdinfo *identity) {
  int argc;
  if (length <= sizeof(argc)) return NULL;
  memcpy(&argc, buffer, sizeof(argc));
  const char *end = buffer + length;
  const char *path = buffer + sizeof(argc);
  const char *path_end = memchr(path, 0, end - path);
  if (!path_end || path_end == path || argc <= 0) return NULL;
  const char *cursor = path_end + 1;
  size_t word_size = (identity->pbi_flags & PROC_FLAG_LP64) ? 8 : 4;
  while ((size_t)(cursor - path) % word_size != 0) {
    if (cursor == end || *cursor != '\0') return NULL;
    cursor++;
  }
  if (argc > end - cursor) return NULL;

  napi_value result, exec_path, argv, environ, item;
  if (napi_create_object(env, &result) != napi_ok || !set_identity(env, result, identity)
      || napi_create_string_utf8(env, path, path_end - path, &exec_path) != napi_ok
      || napi_create_array_with_length(env, argc, &argv) != napi_ok
      || napi_create_array(env, &environ) != napi_ok) return NULL;
  for (int index = 0; index < argc; index++) {
    const char *separator = memchr(cursor, 0, end - cursor);
    if (!separator || napi_create_string_utf8(env, cursor, separator - cursor, &item) != napi_ok
        || napi_set_element(env, argv, index, item) != napi_ok) return NULL;
    cursor = separator + 1;
  }
  while (end > cursor && end[-1] == '\0') {
    const char *entry = end - 1;
    while (entry > cursor && entry[-1] != '\0') entry--;
    if (*entry && !is_apple_string(entry)) break;
    end = entry;
    if (strncmp(entry, "pfz=", 4) == 0 || strncmp(entry, "ptr_munge=", 10) == 0) break;
  }
  uint32_t count = 0;
  while (cursor < end) {
    if (!*cursor) {
      cursor++;
      continue;
    }
    const char *separator = memchr(cursor, 0, end - cursor);
    if (!separator || napi_create_string_utf8(env, cursor, separator - cursor, &item) != napi_ok
        || napi_set_element(env, environ, count++, item) != napi_ok) return NULL;
    cursor = separator + 1;
  }
  if (napi_set_named_property(env, result, "execPath", exec_path) != napi_ok
      || napi_set_named_property(env, result, "argv", argv) != napi_ok
      || napi_set_named_property(env, result, "env", environ) != napi_ok) return NULL;
  return result;
}

static napi_value ProcessCommand(napi_env env, napi_callback_info info) {
  napi_value arg, missing;
  napi_get_null(env, &missing);
  size_t argc = 1;
  pid_t pid;
  struct proc_bsdinfo before;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || !argc
      || !read_pid(env, arg, &pid) || !read_identity(pid, &before)) return missing;
  int limit_mib[] = { CTL_KERN, KERN_ARGMAX };
  int limit = 0;
  size_t size = sizeof(limit);
  if (sysctl(limit_mib, 2, &limit, &size, NULL, 0) != 0 || size != sizeof(limit)
      || limit <= 0 || limit > 16 * 1024 * 1024) return missing;
  long page_size = sysconf(_SC_PAGESIZE);
  if (page_size <= 0 || page_size > 1024 * 1024) return missing;
  size_t capacity = (size_t)limit + 2 * (size_t)page_size + sizeof(int);
  char *buffer = malloc(capacity);
  if (!buffer) return missing;
  int command_mib[] = { CTL_KERN, KERN_PROCARGS2, pid };
  size = capacity;
  napi_value result = NULL;
  int status = sysctl(command_mib, 3, buffer, &size, NULL, 0);
  if (status != 0 && errno == EINVAL) {
    capacity = (size_t)limit + sizeof(int);
    size = capacity;
    status = sysctl(command_mib, 3, buffer, &size, NULL, 0);
  }
  if (status == 0 && size < capacity && unchanged(pid, &before))
    result = parse_command(env, buffer, size, &before);
  free(buffer);
  return result ? result : missing;
}

static napi_value ProcessInfo(napi_env env, napi_callback_info info) {
  napi_value missing;
  if (napi_get_null(env, &missing) != napi_ok) return NULL;
  size_t argc = 2;
  napi_value args[2], result, str;
  pid_t pid;
  bool check = false;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok) return missing;
  if (!argc || !read_pid(env, args[0], &pid)) return missing;
  if (argc > 1 && napi_get_value_bool(env, args[1], &check) != napi_ok) return missing;
  struct proc_bsdinfo before;
  char path[PROC_PIDPATHINFO_MAXSIZE];
  if (!read_identity(pid, &before)
      || proc_pidpath(pid, path, sizeof(path)) <= 0) return missing;
  pid_t sid = getsid(pid), pgid = getpgid(pid);
  if (sid < 0 || pgid < 0) return missing;
  const char *kind = check ? signed_host(pid) : "";
  if (!unchanged(pid, &before) || napi_create_object(env, &result) != napi_ok
      || !set_identity(env, result, &before)) return missing;
  if (!number(env, result, "sid", sid) || !number(env, result, "pgid", pgid)) return missing;
  if (napi_create_string_utf8(env, path, NAPI_AUTO_LENGTH, &str) != napi_ok
      || napi_set_named_property(env, result, "path", str) != napi_ok) return missing;
  if (napi_create_string_utf8(env, kind, NAPI_AUTO_LENGTH, &str) != napi_ok
      || napi_set_named_property(env, result, "hostKind", str) != napi_ok) return missing;
  return result;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "getPeerCredentials", NAPI_AUTO_LENGTH, GetPeerCredentials, NULL, &fn);
  napi_set_named_property(env, exports, "getPeerCredentials", fn);
  napi_create_function(env, "processInfo", NAPI_AUTO_LENGTH, ProcessInfo, NULL, &fn);
  napi_set_named_property(env, exports, "processInfo", fn);
  napi_create_function(env, "processCommand", NAPI_AUTO_LENGTH, ProcessCommand, NULL, &fn);
  napi_set_named_property(env, exports, "processCommand", fn);
  return register_hostsys(env, exports);
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
