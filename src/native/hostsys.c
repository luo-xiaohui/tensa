#include "hostsys.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc.h>
#include <sys/proc_info.h>
#include <unistd.h>
#include <uv.h>

static napi_value fail(napi_env env, int error) {
  napi_throw_error(env, uv_err_name(uv_translate_sys_error(error)), strerror(error));
  return NULL;
}

static bool integer(napi_env env, napi_value arg, int min, int max, int *out) {
  double n;
  if (napi_get_value_double(env, arg, &n) != napi_ok ||
      !(n >= min && n <= max) || n != (int)n) return false;
  *out = (int)n;
  return true;
}

// Measure first. A truncated UTF-8 prefix or an embedded NUL could address a different file.
static bool string_arg(napi_env env, napi_value arg, char *out, size_t capacity) {
  size_t len, copied;
  return napi_get_value_string_utf8(env, arg, NULL, 0, &len) == napi_ok &&
         len > 0 && len < capacity &&
         napi_get_value_string_utf8(env, arg, out, capacity, &copied) == napi_ok &&
         copied == len && !memchr(out, 0, len);
}

static bool entry(napi_env env, napi_value *args, int *dir, char name[256]) {
  return integer(env, args[0], 0, INT_MAX, dir) && string_arg(env, args[1], name, 256) &&
         !strchr(name, '/') && strcmp(name, ".") && strcmp(name, "..");
}

static napi_value fd_result(napi_env env, int fd) {
  if (fd < 0) return fail(env, errno);
  napi_value result;
  if (napi_create_int32(env, fd, &result) == napi_ok) return result;
  close(fd);
  return fail(env, ENOMEM);
}

static napi_value open_dir(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value arg;
  char path[PATH_MAX];
  if (napi_get_cb_info(env, info, &count, &arg, NULL, NULL) != napi_ok ||
      !count || !string_arg(env, arg, path, sizeof(path))) return fail(env, EINVAL);
  return fd_result(env, open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
}

static napi_value open_at(napi_env env, napi_callback_info info) {
  size_t count = 4;
  napi_value args[4];
  char name[256], mode[32];
  int dir, flags, permissions = 0600;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count < 3 ||
      !entry(env, args, &dir, name) || !string_arg(env, args[2], mode, sizeof(mode)) ||
      (count == 4 && !integer(env, args[3], 0, 07777, &permissions))) return fail(env, EINVAL);
  if (!strcmp(mode, "rdonly")) flags = O_RDONLY;
  else if (!strcmp(mode, "rdonly_nonblock")) flags = O_RDONLY | O_NONBLOCK;
  else if (!strcmp(mode, "wronly_excl")) flags = O_WRONLY | O_CREAT | O_EXCL;
  else if (!strcmp(mode, "wronly_append")) flags = O_WRONLY | O_CREAT | O_APPEND;
  else return fail(env, EINVAL);
  return fd_result(env, openat(dir, name, flags | O_NOFOLLOW | O_CLOEXEC, permissions));
}

enum operation { LINK, UNLINK, RENAME, RENAME_EXCLUSIVE };
static napi_value change_entry(napi_env env, napi_callback_info info) {
  size_t count = 4;
  napi_value args[4], result;
  void *data;
  if (napi_get_cb_info(env, info, &count, args, NULL, &data) != napi_ok) return fail(env, EINVAL);
  enum operation op = (enum operation)(uintptr_t)data;
  int src, dst, rc;
  char from[256], to[256];
  if (count < 2 || !entry(env, args, &src, from)) return fail(env, EINVAL);
  if (op == UNLINK) rc = unlinkat(src, from, 0);
  else {
    if (count < 4 || !entry(env, args + 2, &dst, to)) return fail(env, EINVAL);
    if (op == LINK) rc = linkat(src, from, dst, to, 0);
    else if (op == RENAME) rc = renameat(src, from, dst, to);
    else rc = renameatx_np(src, from, dst, to, RENAME_EXCL);
  }
  if (rc < 0) return fail(env, errno);
  napi_get_undefined(env, &result);
  return result;
}

static napi_value list_dir(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value arg, result, item;
  int dir;
  if (napi_get_cb_info(env, info, &count, &arg, NULL, NULL) != napi_ok ||
      !count || !integer(env, arg, 0, INT_MAX, &dir)) return fail(env, EINVAL);
  int fd = dup(dir);
  if (fd < 0) return fail(env, errno);
  DIR *stream = NULL;
  if (fcntl(fd, F_SETFD, FD_CLOEXEC) == 0 && lseek(fd, 0, SEEK_SET) >= 0)
    stream = fdopendir(fd);
  if (!stream) {
    int error = errno;
    close(fd);
    return fail(env, error);
  }
  uint32_t index = 0;
  int error = napi_create_array(env, &result) == napi_ok ? 0 : ENOMEM;
  while (!error) {
    errno = 0;
    struct dirent *de = readdir(stream);
    if (!de) { error = errno; break; }
    if (!strcmp(de->d_name, ".") || !strcmp(de->d_name, "..")) continue;
    if (napi_create_string_utf8(env, de->d_name, de->d_namlen, &item) != napi_ok ||
        napi_set_element(env, result, index++, item) != napi_ok) error = ENOMEM;
  }
  if (closedir(stream) < 0 && !error) error = errno;
  return error ? fail(env, error) : result;
}

// A full buffer is ambiguous. Leave slack even when the size estimate changes mid-scan.
static pid_t *list_pids(uint32_t type, pid_t parent, size_t *count) {
  errno = 0;
  int estimate = proc_listpids(type, parent, NULL, 0);
  const int limit = 1024 * 1024 * sizeof(pid_t);
  if (estimate < 0 || (!estimate && errno) || estimate > limit) return NULL;
  int capacity = estimate + 64 * sizeof(pid_t);
  while (capacity <= limit) {
    pid_t *pids = malloc(capacity);
    if (!pids) return NULL;
    errno = 0;
    int bytes = proc_listpids(type, parent, pids, capacity);
    if (bytes < 0 || (!bytes && (errno || type == PROC_ALL_PIDS)) || bytes % sizeof(pid_t)) {
      free(pids);
      return NULL;
    }
    if (bytes < capacity) {
      *count = bytes / sizeof(pid_t);
      return pids;
    }
    free(pids);
    capacity *= 2;
  }
  return NULL;
}

static bool number(napi_env env, napi_value object, const char *key, double n) {
  napi_value value;
  return napi_create_double(env, n, &value) == napi_ok &&
         napi_set_named_property(env, object, key, value) == napi_ok;
}

enum scan_result { SKIP, ADDED, INDETERMINATE };
static enum scan_result collect(napi_env env, napi_value members, uint32_t index,
                                pid_t pid, pid_t leader, double since, pid_t parent) {
  if (pid <= 0) return SKIP;
  pid_t sid = getsid(pid);
  // Only the all-PID prefilter may encounter inaccessible unrelated sessions.
  if (sid < 0) return (errno == ESRCH || (leader && pid != leader && errno == EPERM))
                        ? SKIP : INDETERMINATE;
  if (leader && sid != leader) return SKIP;
  struct proc_bsdinfo bsd;
  errno = 0;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, sizeof(bsd)) != sizeof(bsd))
    return errno == ESRCH ? SKIP : INDETERMINATE;
  double start = bsd.pbi_start_tvsec * 1000000.0 + bsd.pbi_start_tvusec;
  if (bsd.pbi_status == SZOMB || start < since || (parent && bsd.pbi_ppid != (uint32_t)parent))
    return SKIP;
  pid_t group = getpgid(pid);
  if (group < 0) return errno == ESRCH ? SKIP : INDETERMINATE;
  if (bsd.pbi_pid != (uint32_t)pid || getsid(pid) != sid) return INDETERMINATE;
  napi_value obj;
  if (napi_create_object(env, &obj) != napi_ok || !number(env, obj, "pid", pid) ||
      !number(env, obj, "pgid", group) || !number(env, obj, "sid", sid) ||
      !number(env, obj, "startUs", start) ||
      napi_set_element(env, members, index, obj) != napi_ok) return INDETERMINATE;
  return ADDED;
}

static napi_value session_members(napi_env env, napi_callback_info info) {
  size_t count = 2;
  napi_value args[2], result, members, state;
  int leader;
  double since;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count < 2 ||
      !integer(env, args[0], 1, INT_MAX, &leader) ||
      napi_get_value_double(env, args[1], &since) != napi_ok ||
      !(since >= 0 && since <= 9007199254740991.0) || since != (int64_t)since)
    return fail(env, EINVAL);
  if (napi_create_array(env, &members) != napi_ok) return fail(env, ENOMEM);
  pid_t *pids = list_pids(PROC_ALL_PIDS, 0, &count);
  bool unknown = !pids;
  uint32_t n = 0;
  for (size_t i = 0; pids && i < count; i++) {
    enum scan_result status = collect(env, members, n, pids[i], leader, since, 0);
    if (status == ADDED) n++;
    if (status == INDETERMINATE) unknown = true;
  }
  free(pids);
  const char *label = unknown ? "unknown" : n ? "alive" : "empty";
  if (napi_create_object(env, &result) != napi_ok ||
      napi_create_string_utf8(env, label, NAPI_AUTO_LENGTH, &state) != napi_ok ||
      napi_set_named_property(env, result, "state", state) != napi_ok ||
      napi_set_named_property(env, result, "members", members) != napi_ok) return fail(env, ENOMEM);
  return result;
}

static napi_value descendants(napi_env env, napi_callback_info info) {
  enum { MAX_DESC = 4096 };
  pid_t queue[MAX_DESC + 1];
  size_t count = 1;
  napi_value arg, members;
  if (napi_get_cb_info(env, info, &count, &arg, NULL, NULL) != napi_ok ||
      !count || !integer(env, arg, 1, INT_MAX, queue)) return fail(env, EINVAL);
  if (napi_create_array(env, &members) != napi_ok) return fail(env, ENOMEM);
  size_t tail = 1;
  for (size_t head = 0; head < tail; head++) {
    pid_t *pids = list_pids(PROC_PPID_ONLY, queue[head], &count);
    if (!pids) {
      napi_throw_error(env, "EIO", "Incomplete descendantPids scan: PID enumeration failed");
      return NULL;
    }
    for (size_t i = 0; i < count; i++) {
      size_t j = 0;
      while (j < tail && queue[j] != pids[i]) j++;
      if (j != tail) continue;
      enum scan_result status = collect(env, members, tail - 1, pids[i], 0, 0, queue[head]);
      if (status == INDETERMINATE || (status == ADDED && tail > MAX_DESC)) {
        free(pids);
        napi_throw_error(env, "EIO", status == INDETERMINATE
          ? "Incomplete descendantPids scan: process inspection failed"
          : "Incomplete descendantPids scan: too many descendants");
        return NULL;
      }
      if (status == ADDED) queue[tail++] = pids[i];
    }
    free(pids);
  }
  return members;
}

napi_value register_hostsys(napi_env env, napi_value exports) {
  static const struct { const char *name; napi_callback fn; enum operation op; } methods[] = {
    {"openDir", open_dir, 0}, {"openAt", open_at, 0}, {"listDirAt", list_dir, 0},
    {"linkAt", change_entry, LINK}, {"unlinkAt", change_entry, UNLINK},
    {"renameAt", change_entry, RENAME}, {"renameAtExcl", change_entry, RENAME_EXCLUSIVE},
    {"sessionMembers", session_members, 0}, {"descendantPids", descendants, 0}
  };
  if (!number(env, exports, "hostsysAbi", 1)) return fail(env, ENOMEM);
  for (size_t i = 0; i < sizeof(methods) / sizeof(methods[0]); i++) {
    napi_value fn;
    if (napi_create_function(env, methods[i].name, NAPI_AUTO_LENGTH, methods[i].fn,
                             (void *)(uintptr_t)methods[i].op, &fn) != napi_ok ||
        napi_set_named_property(env, exports, methods[i].name, fn) != napi_ok) return fail(env, ENOMEM);
  }
  return exports;
}
