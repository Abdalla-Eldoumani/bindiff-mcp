#include <stdio.h>

static const char *names[] = {"tea", "coffee", "juice"};
int served = 0;

int can_withdraw(int balance, int amount) {
    return amount <= balance;
}

int price_after_discount(int price) {
    return price - price * 10 / 100;
}

double with_tip(double price) {
    return price * 1.15;
}

void greet(void) {
    puts("welcome to the shop");
}

const char *drink(int i) {
    return names[i % 3];
}

int main(void) {
    int balance = 500, price = price_after_discount(200);
    greet();
    served++;
    if (can_withdraw(balance, price)) {
        printf("%s: %d, %.2f with a tip, %d served\n", drink(served), price, with_tip(price), served);
    }
    return 0;
}
