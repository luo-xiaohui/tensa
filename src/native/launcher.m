#import <Cocoa/Cocoa.h>
#import <UserNotifications/UserNotifications.h>

static NSString *const kNotificationCategoryId = @"TENSA_SUBAGENT_EVENT";
static NSString *const kActionOpenConsole = @"OPEN_CONSOLE";

static BOOL isSafeSessionId(NSString *value) {
    if (![value isKindOfClass:[NSString class]]) return NO;
    NSUInteger len = value.length;
    if (len == 0 || len > 128) return NO;
    static NSCharacterSet *allowed = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        allowed = [NSCharacterSet characterSetWithCharactersInString:@"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-"];
    });
    return [value rangeOfCharacterFromSet:[allowed invertedSet]].location == NSNotFound;
}

static NSString *safeString(id val, NSUInteger limit) {
    if (![val isKindOfClass:[NSString class]]) return @"";
    NSString *s = (NSString *)val;
    if (s.length <= limit) return s;
    if (limit == 0) return @"";
    NSRange range = [s rangeOfComposedCharacterSequenceAtIndex:limit - 1];
    NSUInteger cut = (NSMaxRange(range) <= limit) ? NSMaxRange(range) : range.location;
    return [s substringToIndex:cut];
}

static void registerNotificationCategories(UNUserNotificationCenter *center) {
    UNNotificationAction *openConsole = [UNNotificationAction actionWithIdentifier:kActionOpenConsole
                                                                             title:@"在控制台查看"
                                                                           options:UNNotificationActionOptionForeground];
    UNNotificationCategory *category = [UNNotificationCategory categoryWithIdentifier:kNotificationCategoryId
                                                                              actions:@[openConsole]
                                                                    intentIdentifiers:@[]
                                                                              options:UNNotificationCategoryOptionNone];
    [center setNotificationCategories:[NSSet setWithObject:category]];
}

static NSString *resolveTargetBundleId(NSString *hostKind, NSString *backend, NSString *status) {
    if (([status isEqualToString:@"approval_required"] || [status isEqualToString:@"waiting_approval"]) &&
        [backend isEqualToString:@"gemini-desktop"]) {
        return @"com.google.GeminiMacOS";
    }
    if ([hostKind isEqualToString:@"claude"]) return @"com.anthropic.claudefordesktop";
    if ([hostKind isEqualToString:@"codex"]) return @"com.openai.codex";
    return @"com.google.antigravity";
}

static BOOL activateRunningBundle(NSString *bundleId) {
    if (!bundleId.length) return NO;
    NSArray<NSRunningApplication *> *apps = [NSRunningApplication runningApplicationsWithBundleIdentifier:bundleId];
    for (NSRunningApplication *target in apps) {
        if (target.isTerminated) continue;
        if (target.isHidden) [target unhide];
        if ([target activateWithOptions:NSApplicationActivateAllWindows]) {
            return YES;
        }
    }
    return NO;
}

// Only the fixed settings link and allowlisted notification clicks are routable.
// No arbitrary paths, URLs, credentials or commands are accepted from external callers.
@interface Launcher : NSObject <NSApplicationDelegate, UNUserNotificationCenterDelegate>
@property BOOL handledURL;
@property BOOL handledNotification;
@property BOOL launchedForNotification;
@end
@implementation Launcher
- (void)startWithArgs:(NSArray<NSString *> *)extraArgs showAlert:(BOOL)showAlert completion:(void (^)(BOOL ok))completion {
    void (^finish)(BOOL) = ^(BOOL ok) {
        if (!ok && showAlert) {
            NSAlert *alert = [NSAlert new];
            alert.messageText = @"暂时无法打开 Tensa";
            alert.informativeText = @"请检查本机 Tensa 服务与安装路径。";
            [alert runModal];
        }
        if (completion) completion(ok);
    };
    NSDictionary *config = NSBundle.mainBundle.infoDictionary;
    NSString *nodePath = config[@"TensaNode"] ?: config[@"SubagentsNode"];
    NSString *mgrPath = config[@"TensaManager"] ?: config[@"SubagentsManager"];
    if (![nodePath isKindOfClass:[NSString class]] || ![mgrPath isKindOfClass:[NSString class]]) {
        finish(NO);
        return;
    }
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:nodePath];
    NSMutableArray<NSString *> *args = [NSMutableArray arrayWithObject:mgrPath];
    [args addObjectsFromArray:extraArgs];
    task.arguments = args;

    __block BOOL settled = NO;
    dispatch_source_t timeoutTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(timeoutTimer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(15.0 * NSEC_PER_SEC)), DISPATCH_TIME_FOREVER, (uint64_t)(0.1 * NSEC_PER_SEC));
    dispatch_source_set_event_handler(timeoutTimer, ^{
        if (settled) return;
        settled = YES;
        dispatch_source_cancel(timeoutTimer);
        if (task.isRunning) [task terminate];
        finish(NO);
    });
    task.terminationHandler = ^(NSTask *finishedTask) {
        int status = finishedTask.terminationStatus;
        dispatch_async(dispatch_get_main_queue(), ^{
            if (settled) return;
            settled = YES;
            dispatch_source_cancel(timeoutTimer);
            finish(status == 0);
        });
    };
    NSError *error = nil;
    if (![task launchAndReturnError:&error]) {
        settled = YES;
        dispatch_source_cancel(timeoutTimer);
        finish(NO);
        return;
    }
    dispatch_resume(timeoutTimer);
}
- (void)start:(NSString *)action completion:(void (^)(BOOL ok))completion {
    [self startWithArgs:@[action] showAlert:YES completion:completion];
}
- (void)openConsoleForSession:(NSString *)sessionId completion:(void (^)(BOOL ok))completion {
    if (isSafeSessionId(sessionId)) {
        [self startWithArgs:@[@"--open-session", sessionId] showAlert:NO completion:completion];
    } else {
        [self startWithArgs:@[@"--open"] showAlert:NO completion:completion];
    }
}
- (void)applicationWillFinishLaunching:(NSNotification *)note {
    (void)note;
    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    center.delegate = self;
    registerNotificationCategories(center);
}
- (void)application:(NSApplication *)app openURLs:(NSArray<NSURL *> *)urls {
    self.handledURL = YES;
    for (NSURL *url in urls) {
        if ([url.absoluteString isEqualToString:@"tensa://settings"] ||
            [url.absoluteString isEqualToString:@"agysubagents://settings"]) {
            [self start:@"--settings" completion:^(BOOL ok) {
                (void)ok;
                [app terminate:nil];
            }];
            return;
        }
    }
    [app terminate:nil];
}
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
    (void)center;
    self.handledNotification = YES;
    NSDictionary *info = response.notification.request.content.userInfo ?: @{};
    NSString *hostKind = safeString(info[@"hostKind"], 32);
    NSString *backend = safeString(info[@"backend"], 32);
    NSString *status = safeString(info[@"status"], 40);
    NSString *sessionId = safeString(info[@"sessionId"], 128);
    void (^doneBlock)(void) = ^{
        if (completionHandler) completionHandler();
        dispatch_async(dispatch_get_main_queue(), ^{
            [NSApp terminate:nil];
        });
    };
    if ([response.actionIdentifier isEqualToString:kActionOpenConsole]) {
        [self openConsoleForSession:sessionId completion:^(BOOL ok) {
            (void)ok;
            doneBlock();
        }];
        return;
    } else if (![response.actionIdentifier isEqualToString:UNNotificationDismissActionIdentifier]) {
        NSString *bundleId = resolveTargetBundleId(hostKind, backend, status);
        if (!activateRunningBundle(bundleId)) {
            [self openConsoleForSession:sessionId completion:^(BOOL ok) {
                (void)ok;
                doneBlock();
            }];
            return;
        }
    }
    doneBlock();
}
- (void)applicationDidFinishLaunching:(NSNotification *)note {
    if (note.userInfo[@"NSApplicationLaunchUserNotificationKey"] != nil || self.handledNotification) {
        self.launchedForNotification = YES;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3.0 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            if (self.handledNotification) return;
            [NSApp terminate:nil];
        });
        return;
    }
    // Wait briefly so macOS can deliver a pending UNNotificationResponse before assuming Spotlight launch.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.15 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        if (self.handledURL || self.handledNotification || self.launchedForNotification) return;
        [self start:@"--open" completion:^(BOOL ok) {
            (void)ok;
            [NSApp terminate:nil];
        }];
    });
}
@end

static int sendNativeNotification(void) {
    NSFileHandle *stdinHandle = [NSFileHandle fileHandleWithStandardInput];
    NSMutableData *raw = [NSMutableData data];
    const NSUInteger kMaxStdinBytes = 64 * 1024;
    while (YES) {
        NSData *chunk = [stdinHandle readDataOfLength:4096];
        if (!chunk.length) break;
        if (raw.length + chunk.length > kMaxStdinBytes) return 1;
        [raw appendData:chunk];
    }
    if (!raw.length) return 1;
    id parsed = [NSJSONSerialization JSONObjectWithData:raw options:0 error:nil];
    if (![parsed isKindOfClass:[NSDictionary class]]) return 1;
    NSDictionary *payload = (NSDictionary *)parsed;
    NSString *title = safeString(payload[@"title"], 100);
    NSString *subtitle = safeString(payload[@"subtitle"], 100);
    NSString *body = safeString(payload[@"body"], 240);
    NSString *reqId = safeString(payload[@"id"], 128);
    NSString *hostKind = safeString(payload[@"hostKind"], 32);
    NSString *backend = safeString(payload[@"backend"], 32);
    NSString *status = safeString(payload[@"status"], 40);
    NSString *sessionId = safeString(payload[@"sessionId"], 128);
    if (!title.length) title = @"Tensa";
    if (!reqId.length) reqId = [[NSUUID UUID] UUIDString];

    UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
    registerNotificationCategories(center);

    __block BOOL done = NO;
    __block int exitCode = 0;
    __block BOOL prompting = NO;

    [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        if (settings.authorizationStatus == UNAuthorizationStatusDenied) {
            dispatch_async(dispatch_get_main_queue(), ^{
                done = YES;
            });
            return;
        }
        if (settings.authorizationStatus == UNAuthorizationStatusNotDetermined) {
            dispatch_async(dispatch_get_main_queue(), ^{
                prompting = YES;
            });
        }
        [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound)
                              completionHandler:^(BOOL granted, NSError *authError) {
            (void)authError;
            if (!granted) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    done = YES;
                });
                return;
            }
            UNMutableNotificationContent *content = [UNMutableNotificationContent new];
            content.title = title;
            if (subtitle.length) content.subtitle = subtitle;
            content.body = body;
            content.sound = [UNNotificationSound defaultSound];
            content.categoryIdentifier = kNotificationCategoryId;
            NSMutableDictionary *userInfo = [NSMutableDictionary dictionary];
            if (hostKind.length) userInfo[@"hostKind"] = hostKind;
            if (backend.length) userInfo[@"backend"] = backend;
            if (status.length) userInfo[@"status"] = status;
            if (isSafeSessionId(sessionId)) userInfo[@"sessionId"] = sessionId;
            content.userInfo = userInfo;

            UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:reqId content:content trigger:nil];
            [center addNotificationRequest:request withCompletionHandler:^(NSError *addError) {
                int code = addError ? 1 : 0;
                dispatch_async(dispatch_get_main_queue(), ^{
                    exitCode = code;
                    done = YES;
                });
            }];
        }];
    }];

    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:4.0];
    while (!done) {
        if (prompting) {
            deadline = [NSDate dateWithTimeIntervalSinceNow:20.0];
            prompting = NO;
        }
        if ([[NSDate date] compare:deadline] != NSOrderedAscending) break;
        [[NSRunLoop currentRunLoop] runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
    }
    return exitCode;
}
// The authenticated workbench starts this mode as a local child process.
// Read no user-provided arguments. A cancellation emits an empty response.
static int pickDirectory(NSApplication *app) {
    [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
    [app activateIgnoringOtherApps:YES];
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.title = @"Tensa";
    panel.message = @"选择 Tensa 使用的文件夹";
    panel.prompt = @"选择文件夹";
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = NO;
    panel.allowsMultipleSelection = NO;
    panel.canCreateDirectories = YES;
    if ([panel runModal] == NSModalResponseOK && panel.URL.isFileURL) {
        NSData *path = [panel.URL.path dataUsingEncoding:NSUTF8StringEncoding];
        [[NSFileHandle fileHandleWithStandardOutput] writeData:path];
    }
    return 0;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc == 2 && !strcmp(argv[1], "--notify")) return sendNativeNotification();
        NSApplication *app = NSApplication.sharedApplication;
        if (argc == 2 && !strcmp(argv[1], "--pick-directory")) return pickDirectory(app);
        __attribute__((objc_precise_lifetime)) Launcher *delegate = [Launcher new];
        app.delegate = delegate;
        [app run];
        (void)delegate;
    }
    return 0;
}
