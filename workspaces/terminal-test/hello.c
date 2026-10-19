#include <stdio.h>

static int factorial(int n) {
    if (n <= 1) return 1;
    return n * factorial(n - 1);
}

int main(void) {
    int total = 0;
    for (int i = 1; i <= 5; i++) {
        total += factorial(i);
    }
    printf("total = %d\n", total);
    return 0;
}
