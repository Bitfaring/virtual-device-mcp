// Virtual Device MCP's virtual game controller for simulators. It builds an extended gamepad in this process and forwards
// its state to a booted simulator, the same way Xcode forwards a controller that is connected to the Mac.
// A game then sees an ordinary controller: on Apple TV this is how a Unity game reads input (it does not listen
// to the remote presses XCUITest can send).
//
//   vdevice-pad <udid> <step>[,<step>...] [holdMs]
//   steps: up down left right (d-pad), a b x y, menu options, l1 r1 l2 r2. Each is pressed, held and released.
//
// This uses SimulatorKit and CoreSimulator, private frameworks of Xcode: it may need changes for a new Xcode.
#import <Foundation/Foundation.h>
#import <GameController/GameController.h>
#import <objc/message.h>
#import <dlfcn.h>

typedef void *(*PadMessage)(GCExtendedGamepad *);
static id client;

static void fail(NSString *message) {
    fprintf(stderr, "%s\n", message.UTF8String);
    exit(1);
}

static void post(void *message) {
    if (!message) fail(@"SimulatorKit returned no controller message");
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    void (^completion)(NSError *) = ^(NSError *error) {
        if (error) fprintf(stderr, "the simulator refused the controller event: %s\n", error.localizedDescription.UTF8String);
        dispatch_semaphore_signal(done);
    };
    ((void (*)(id, SEL, void *, BOOL, id, id))objc_msgSend)(client, sel_registerName("sendWithMessage:freeWhenDone:completionQueue:completion:"),
                                                            message, YES, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), completion);
    dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC));
}

static NSString *developerDir(void) {
    NSString *fromEnvironment = NSProcessInfo.processInfo.environment[@"DEVELOPER_DIR"];
    if (fromEnvironment.length) return fromEnvironment;
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/xcode-select"];
    task.arguments = @[@"-p"];
    NSPipe *pipe = [NSPipe pipe];
    task.standardOutput = pipe;
    if (![task launchAndReturnError:nil]) fail(@"could not run xcode-select");
    [task waitUntilExit];
    NSString *output = [[NSString alloc] initWithData:[pipe.fileHandleForReading readDataToEndOfFile] encoding:NSUTF8StringEncoding];
    return [output stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
}

int main(int argc, char **argv) { @autoreleasepool {
    if (argc < 3) fail(@"usage: vdevice-pad <udid> <step>[,<step>...] [holdMs]");
    NSString *developer = developerDir();
    NSString *xcode = developer.stringByDeletingLastPathComponent; // <Xcode.app>/Contents
    void *kit = NULL;
    for (NSString *path in @[[xcode stringByAppendingPathComponent:@"SharedFrameworks/SimulatorKit.framework/SimulatorKit"],
                             [developer stringByAppendingPathComponent:@"Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit"]]) {
        if ((kit = dlopen(path.fileSystemRepresentation, RTLD_NOW))) break;
    }
    if (!dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW) || !kit) {
        fail([NSString stringWithFormat:@"could not load Xcode's simulator frameworks (developer directory: %@)", developer]);
    }
    PadMessage message = dlsym(kit, "IndigoHIDMessageForGameControllerEvent");
    Class contextClass = NSClassFromString(@"SimServiceContext"), clientClass = NSClassFromString(@"SimulatorKit.SimDeviceLegacyHIDClient");
    if (!message || !contextClass || !clientClass) fail(@"this Xcode's SimulatorKit no longer has the controller interface Virtual Device MCP uses");

    NSError *error = nil;
    id context = ((id (*)(id, SEL, id, NSError **))objc_msgSend)(contextClass, sel_registerName("sharedServiceContextForDeveloperDir:error:"), developer, &error);
    id deviceSet = context ? ((id (*)(id, SEL, NSError **))objc_msgSend)(context, sel_registerName("defaultDeviceSetWithError:"), &error) : nil;
    NSDictionary *devices = deviceSet ? ((id (*)(id, SEL))objc_msgSend)(deviceSet, sel_registerName("devicesByUDID")) : nil;
    NSUUID *udid = [[NSUUID alloc] initWithUUIDString:@(argv[1])];
    id device = udid ? devices[udid] : nil;
    if (!device) fail([NSString stringWithFormat:@"no simulator %s", argv[1]]);
    client = ((id (*)(id, SEL, id, NSError **))objc_msgSend)([clientClass alloc], sel_registerName("initWithDevice:error:"), device, &error);
    if (!client) fail([NSString stringWithFormat:@"could not open the simulator's input channel: %@", error.localizedDescription ?: @"is it booted?"]);

    double holdMs = argc > 3 ? MAX(30, atof(argv[3])) : 150;
    GCExtendedGamepad *pad = [GCController controllerWithExtendedGamepad].extendedGamepad;
    NSDictionary<NSString *, GCControllerButtonInput *> *buttons = @{
        @"a": pad.buttonA, @"b": pad.buttonB, @"x": pad.buttonX, @"y": pad.buttonY, @"menu": pad.buttonMenu,
        @"l1": pad.leftShoulder, @"r1": pad.rightShoulder, @"l2": pad.leftTrigger, @"r2": pad.rightTrigger,
    };
    NSMutableDictionary *all = [buttons mutableCopy];
    if (pad.buttonOptions) all[@"options"] = pad.buttonOptions;
    NSDictionary<NSString *, NSArray<NSNumber *> *> *directions = @{ @"right": @[@1, @0], @"left": @[@-1, @0], @"up": @[@0, @1], @"down": @[@0, @-1] };

    NSArray<NSString *> *steps = [@(argv[2]).lowercaseString componentsSeparatedByString:@","];
    for (NSString *step in steps) {
        if (!all[step] && !directions[step]) {
            fail([NSString stringWithFormat:@"unknown controller button \"%@\". Use: up, down, left, right, %@", step,
                  [[all.allKeys sortedArrayUsingSelector:@selector(compare:)] componentsJoinedByString:@", "]]);
        }
    }

    usleep(400000);      // the input channel needs a moment after it opens
    post(message(pad));  // a neutral state first, so the simulator knows the controller
    usleep(250000);
    for (NSString *step in steps) {
        GCControllerButtonInput *button = all[step];
        NSArray<NSNumber *> *direction = directions[step];
        if (button) [button setValue:1]; else [pad.dpad setValueForXAxis:direction[0].floatValue yAxis:direction[1].floatValue];
        post(message(pad));
        usleep((useconds_t)(holdMs * 1000));
        if (button) [button setValue:0]; else [pad.dpad setValueForXAxis:0 yAxis:0];
        post(message(pad));
        usleep(180000);
    }
} return 0; }
