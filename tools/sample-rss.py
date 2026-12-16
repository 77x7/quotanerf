"""Sample a single isolated benchmark child from outside its address space."""
import ctypes
import json
import os
import subprocess
import sys
import time


def rss_reader(child):
    if sys.platform == "win32":
        # PROCESS_MEMORY_COUNTERS starts with two DWORDs, peak and current working set.
        counters = (ctypes.c_size_t * 10)()
        handle = ctypes.c_void_p(int(child._handle))
        query = ctypes.windll.psapi.GetProcessMemoryInfo

        def read():
            if query(handle, counters, ctypes.sizeof(counters)):
                return counters[2]
    elif sys.platform == "darwin":
        # PROC_PIDTASKINFO starts with virtual size and resident size in bytes.
        query = ctypes.CDLL("/usr/lib/libproc.dylib").proc_pidinfo
        info = (ctypes.c_uint64 * 12)()

        def read():
            if query(child.pid, 4, 0, info, ctypes.sizeof(info)) >= 16:
                return info[1]
    elif sys.platform == "linux":
        page_size = os.sysconf("SC_PAGE_SIZE")

        def read():
            try:
                with open(f"/proc/{child.pid}/statm") as stat:
                    return int(stat.read().split()[1]) * page_size
            except FileNotFoundError:
                return None
    else:
        raise RuntimeError("Unsupported memory counter platform")
    return read


def measure():
    # Keep Python's PATH for the sampler, but exclude installed provider CLIs from the trial.
    env = dict(os.environ, PATH=os.environ["HOME"])
    start = time.perf_counter_ns()
    with subprocess.Popen(sys.argv[1:], env=env, stdout=subprocess.DEVNULL) as child:
        read = rss_reader(child)
        samples = []
        while child.poll() is None:
            rss = read()
            if rss:
                samples.append((time.perf_counter_ns(), rss))
            time.sleep(0.00025)
        end = time.perf_counter_ns()
        if child.returncode:
            sys.exit(child.returncode)
    if not samples:
        raise RuntimeError("Check finished before the first RSS sample")
    # Integrate at actual sample times because OS timer precision varies.
    intervals = zip(samples, samples[1:] + [(end, 0)])
    area = sum(rss * (stop - t) for (t, rss), (stop, _) in intervals)
    return dict(ms=(end - start) / 1e6, mb=area / (end - samples[0][0]) / 1e6,
                samples=len(samples))


if __name__ == "__main__":
    print(json.dumps(measure()))
